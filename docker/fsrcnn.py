"""Stream timestamped FSRCNN frames to the hardware encoder without an intermediate file."""
from fractions import Fraction
import hashlib
from itertools import chain
from pathlib import Path
import signal
import subprocess
import sys

import av
import numpy as np
import torch
import torch.nn.functional as F
from tensorflow.core.framework import graph_pb2

MODEL_SHA256 = "366b33f0084c7b3f2bf6724f0a2c77bca94fcec9d7b6d72389d330073b380d5c"


def load_model():
    data = Path(__file__).with_name("FSRCNN_x2.pb").read_bytes()
    if hashlib.sha256(data).hexdigest() != MODEL_SHA256:
        raise ValueError("The FSRCNN model checksum failed.")
    graph = graph_pb2.GraphDef.FromString(data)
    tensors = {n.name: n.attr["value"].tensor for n in graph.node if n.op == "Const"}

    def weight(key):
        tensor = tensors[key]
        shape = [d.size for d in tensor.tensor_shape.dim]
        values = (np.frombuffer(tensor.tensor_content, dtype="<f4").copy()
                  if tensor.tensor_content else np.array(tensor.float_val, dtype=np.float32))
        return torch.from_numpy(values.reshape(shape)).half().cuda()

    layers = []
    for i in range(1, 9):
        # TensorFlow stores convolution kernels as height, width, input, output.
        kernel = weight(f"f{i}").permute(3, 2, 0, 1).contiguous(memory_format=torch.channels_last)
        layers.append((kernel, weight(f"b{i}"), weight(f"alpha{i}") if i < 8 else None))
    return layers


def plane_view(plane):
    return np.frombuffer(plane, dtype="<u2").reshape(plane.height, plane.line_size // 2)[:, :plane.width]


def upscale(frame, layers):
    h, w = frame.height, frame.width
    planes = frame.reformat(format="yuv420p10le").planes
    pixels = np.concatenate([plane_view(p).reshape(-1) for p in planes]).reshape(-1, w)
    src = torch.from_numpy(pixels.astype(np.int16)).cuda().float()
    # The trained network operates on luma. Reflect at the border to avoid dark seams.
    y = F.pad(src[None, None, :h] / 1023, (8, 8, 8, 8), mode="reflect").half()
    for kernel, bias, slope in layers[:-1]:
        y = F.prelu(F.conv2d(y, kernel, bias, padding=kernel.size(2) // 2), slope)
    kernel, bias, _ = layers[-1]
    y = F.pixel_shuffle(F.conv2d(y, kernel), 2) + bias
    uv = F.interpolate(src[h:].reshape(1, 2, h // 2, w // 2), scale_factor=2,
                       mode="bicubic", align_corners=False)
    result = torch.cat([y[0, 0, 16:-16, 16:-16].float() * 1023, uv.reshape(h, 2*w)])
    raw = result.round().clamp_(0, 1023).short().cpu().numpy().view(np.uint16)
    out = av.VideoFrame(w * 2, h * 2, "yuv420p10le")
    plane_view(out.planes[0])[:] = raw[:2*h]
    for plane, values in zip(out.planes[1:], raw[2*h:].reshape(2, h, w)):
        plane_view(plane)[:] = values
    out.pts, out.time_base = frame.pts, frame.time_base
    return out


def deinterlace(first, frames):
    # Some decoders expose the pixel format only after decoding the first frame.
    graph = av.filter.Graph()
    graph.link_nodes(graph.add_buffer(template=first),
                     graph.add("bwdif", "mode=send_frame:parity=auto:deint=all"),
                     graph.add("buffersink"))
    graph.configure()
    for frame in chain((first,), frames):
        graph.push(frame)
        while True:
            try:
                yield graph.pull()
            except av.error.BlockingIOError:
                break
    graph.push(None)
    while True:
        try:
            yield graph.pull()
        except av.error.EOFError:
            return


@torch.inference_mode()
def process(path, index, command, upscale_only):
    torch.set_num_threads(2)
    layers = load_model()
    with av.open(path) as source:
        video = source.streams[int(index)] if index else source.streams.video[0]
        if min(video.width, video.height) < 16 or video.width % 2 or video.height % 2:
            raise ValueError("FSRCNN requires even video dimensions of at least 16 pixels.")
        frames = source.decode(video)
        first = next(frames, None)
        if first is None:
            raise ValueError("The video has no readable frames.")
        frames = chain((first,), frames) if upscale_only else deinterlace(first, frames)
        # NUT carries the original timestamps, including variable frame durations.
        # Raw NUT video can lose anamorphic pixel geometry between libraries.
        sar = video.sample_aspect_ratio or 1
        vf = command.index("-vf") + 1
        command[vf] = f"setsar=sar={sar}:max=65535," + command[vf]
        encoder = subprocess.Popen(command, stdin=subprocess.PIPE)
        try:
            with av.open(encoder.stdin, mode="w", format="nut") as mux:
                stream = mux.add_stream("rawvideo", rate=video.average_rate or video.guessed_rate)
                stream.width, stream.height = video.width * 2, video.height * 2
                stream.pix_fmt = "yuv420p10le"
                stream.codec_context.time_base = video.time_base
                for frame in frames:
                    mux.mux(stream.encode(upscale(frame, layers)))
                mux.mux(stream.encode(None))
            encoder.stdin.close()
            if encoder.wait():
                raise RuntimeError("The hardware encoder failed during AI restoration.")
        finally:
            if encoder.poll() is None:
                encoder.kill()
                encoder.wait()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    if sys.argv[1:] == ["--probe"]:
        sample = av.VideoFrame(32, 32, "yuv420p10le")
        sample.pts, sample.time_base = 0, Fraction(1, 1000)
        upscale(sample, load_model())
    else:
        args = sys.argv[1:]
        upscale_only = args[0] == "--upscale-only"
        if upscale_only:
            args = args[1:]
        process(args[0], args[1], args[2:], upscale_only)
