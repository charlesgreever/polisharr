import type { SVGProps } from "react";

function Svg(props: SVGProps<SVGSVGElement>) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" width="18" height="18" {...props} />;
}

function lineIcon(path: string) {
  return (props?: SVGProps<SVGSVGElement>) => (
    <Svg strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={path} /></Svg>
  );
}

export const Icons = {
  user: lineIcon("M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2"),
  bell: lineIcon("M18 10a6 6 0 1 0-12 0c0 4-2 5-2 7h16c0-2-2-3-2-7M10 21h4"),
  link: lineIcon("M9 15l6-6m-5-2 2-2a5 5 0 1 1 7 7l-2 2m-3 3-2 2a5 5 0 1 1-7-7l2-2"),
  key: lineIcon("M10 14a6 6 0 1 0 0-6 6 6 0 0 0-.5 5L3 19v3h4v-3h3v-2l2-2M16 8h.1"),
  exclude: lineIcon("M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M6 6l12 12"),
  refresh: lineIcon("M20 5v5h-5M4 19v-5h5M20 10a8.2 8.2 0 0 0-15-2M4 14a8.2 8.2 0 0 0 15 2"),
  more: lineIcon("M5 12h.6m6 0h.6m6 0h.6M5 11v2m7-2v2m7-2v2"),
  chevron: lineIcon("m9 6 6 6-6 6"),
  down: lineIcon("m6 9 6 6 6-6"),
  up: lineIcon("m6 15 6-6 6 6"),
  arrow: lineIcon("M4 12h16m-6-6 6 6-6 6"),
  trash: lineIcon("M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"),
  replace: lineIcon("M3 7h17l-4-4m5 14H4l4 4"),
  sliders: lineIcon("M4 7h5m4 0h7M4 17h9m4 0h3M9 4h4v6H9zM13 14h4v6h-4z"),
  pause: lineIcon("M8 5v14m8-14v14"),
  play: lineIcon("M6 4v16l13-8z"),
  stop: lineIcon("M5 5h14v14H5z"),
  close: lineIcon("m6 6 12 12M6 18 18 6"),
  logs: lineIcon("M4 4h16v16H4zM8 9l3 3-3 3m5 0h3"),
  node: lineIcon("M4 4h16v6H4zM4 14h16v6H4zM8 7h.1M8 17h.1"),
  tracks: lineIcon("M4 10v4m4-9v14m4-12v10m4-14v18m4-11v4"),
  layers: lineIcon("m3 7 9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4"),
  check: lineIcon("m5 12 4 4 10-10"),
  film: lineIcon("M3 5h18v14H3zM7 5v14m10-14v14M3 10h4m10 0h4M3 14h4m10 0h4"),
  flag: lineIcon("M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0"),
  clear: lineIcon("M4 6h16M4 12h10M4 18h6m5-3 6 6m0-6-6 6"),
  home: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M4 11.5 12 4l8 7.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1z" /></Svg>
  ),
  movies: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M10 9.5v5l4-2.5z" /></Svg>
  ),
  series: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></Svg>
  ),
  suggestions: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18" /></Svg>
  ),
  queue: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M4 6h16M4 12h10M4 18h7" /><path d="M16 14l4 3-4 3z" /></Svg>
  ),
  review: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M5 12l4 4 10-10" /></Svg>
  ),
  playback: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M10 9.5v5l4-2.5z" /></Svg>
  ),
  errors: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" /></Svg>
  ),
  history: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><circle cx="12" cy="12" r="8" /><path d="M12 8v5l3 2" /></Svg>
  ),
  settings: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><circle cx="12" cy="12" r="3" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" /></Svg>
  ),
  search: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><circle cx="11" cy="11" r="6" /><path d="M20 20l-3.5-3.5" /></Svg>
  ),
  menu: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M4 7h16M4 12h16M4 17h16" /></Svg>
  ),
  sun: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M18.4 5.6l-1.1 1.1M6.7 17.3 5.6 18.4" />
    </Svg>
  ),
  moon: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M17 14.5A7 7 0 0 1 9.5 7 7.2 7.2 0 1 0 17 14.5z" /></Svg>
  ),
  help: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 1 1 3.3 2.4c-.8.4-1.3 1-1.3 1.8V14M12 17h.01" /></Svg>
  ),
  stereo: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}>
      <path d="M3 8.5h3.2L9 11v2l-2.8 2.5H3a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z" />
      <circle cx="4.4" cy="12" r="1" />
      <path d="M21 8.5h-3.2L15 11v2l2.8 2.5H21a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1z" />
      <circle cx="19.6" cy="12" r="1" />
    </Svg>
  ),
  exempt: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M12 3 4 7v5c0 5 3.5 8 8 9 4.5-1 8-4 8-9V7z" /></Svg>
  ),
  open: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><path d="M14 5h5v5M19 5l-9 9" /><path d="M11 5H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5" /></Svg>
  ),
  bug: (p?: SVGProps<SVGSVGElement>) => (
    <Svg {...p}><circle cx="12" cy="14" r="6" /><path d="M8 8l-2-3M16 8l2-3M6 14H3M21 14h-3M8 20l-2 2M16 20l2 2" /></Svg>
  ),
};
