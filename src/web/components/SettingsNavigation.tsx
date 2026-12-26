import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Icons } from "./icons";
import { QuickSearch } from "./Search";
import { PageHead } from "./Shell";

const groups = ["Library", "Processing", "Integrations", "Access"] as const;
const sections = {
  language: ["Library", "Language & Review", "review"],
  suggestions: ["Library", "Suggestions & Imports", "suggestions"],
  caps: ["Library", "Size Caps", "layers"],
  exclusions: ["Library", "Exclusions", "exclude"],
  encode: ["Processing", "Encoding & Schedule", "film"],
  nodes: ["Processing", "Encode Nodes", "node"],
  playback: ["Processing", "Jellyfin Playback", "playback"],
  connections: ["Integrations", "Connections", "link"],
  alerts: ["Integrations", "Notifications", "bell"],
  webhooks: ["Integrations", "Import Webhooks", "refresh"],
  widget: ["Integrations", "Homepage Widget", "home"],
  account: ["Access", "Account & Sign-In", "user"],
  agent: ["Access", "AI Agent Access", "key"],
} as const;

export type SettingsSection = keyof typeof sections;
const keys = Object.keys(sections) as SettingsSection[];
const settingsIndex: Record<SettingsSection, Array<[string, string, string]>> = {
  language: [
    ["language", "Preferred languages", "audio subtitle tracks eng english"],
    ["confirm", "Confirm language for cleanup", "optimize confirmation"],
    ["folder", "Review folder", "storage disk destination path location copies sidecar"],
    ["write", "Write finished files", "direct write automatic replace originals integrity check review sidecar keep"],
  ],
  suggestions: [
    ["queueNewImports", "Queue new imports automatically", "arr radarr sonarr automatic auto queue delay upgrades downloads"],
    ["finish", "How imports finish", "direct write replace sidecar review follow"],
    ["removeNonPreferredAudio", "Remove non-preferred audio tracks", "language cleanup"],
    ["removeCommentary", "Remove commentary tracks", "audio director comments"],
    ["removeNonPreferredSubtitles", "Remove non-preferred subtitles", "language cleanup"],
    ["addStereo", "Add stereo from surround audio", "aac downmix 5.1"],
    ["identifyUnknownLanguages", "Identify unknown languages", "missing tags subtitle audio language detection"],
    ["transcodeToSizeCap", "Transcode files over their size cap", "large files limits"],
    ["transcodeBelowHevc", "Transcode older video formats", "codec hevc av1 h264 target below"],
    ["convertMp4ToMkv", "Convert MP4 to MKV", "remux"],
    ["convertIsoToMkv", "Convert ISO to MKV", "disc image remux"],
    ["searchPreferredLanguage", "Search for preferred audio", "radarr sonarr language"],
  ],
  caps: [
    ["limits", "Movie and TV size limits", "gb per hour 4k hdr sdr 1080p compression"],
    ["profiles", "Sync and assign quality profiles", "radarr sonarr auto assign"],
  ],
  exclusions: [["rules", "Exclude files from suggestions", "folder path ignore tag id title quality profile"]],
  encode: [
    ["target", "Movie and TV encode targets", "codec hevc av1 GPU hardware"],
    ["jobs", "Concurrent jobs", "simultaneous limit concurrency performance"],
    ["conservative", "Conservative performance mode", "aac audio bitrate quality"],
    ["hours", "Off-peak hours", "off peak schedule hold jobs window time start end night"],
  ],
  nodes: [
    ["machines", "Machine assignments and capacity", "default encode node any open node concurrent jobs worker slots drain gpu"],
    ["cluster", "Cluster token", "generate rotate worker join secret"],
  ],
  playback: [
    ["observe", "Observe playback", "monitor player sessions test access"],
    ["retain", "Keep viewing history", "record playback sessions"],
    ["history", "Clear viewing history", "delete remove recorded sessions"],
    ["protect", "Let playback take priority", "protect nodes gpu pause hold jobs video"],
    ["replace", "Protect file replacement", "covered libraries keep direct write"],
  ],
  connections: [
    [
      "servers",
      "Manage library and player connections",
      "radarr sonarr jellyfin plex server url api keys token test pause enable refresh",
    ],
  ],
  alerts: [
    ["events", "Notification events", "alerts review ready failures jobs direct write waiting"],
    ["timing", "Review link and daily reminders", "alerts digest window schedule time url"],
    ["quiet", "Quiet hours", "hold messages alerts time schedule start end"],
    ["hook", "Notification webhook", "alerts home assistant ntfy url token"],
    ["email", "Email delivery", "smtp server security port password alerts starttls tls"],
    ["discord", "Discord webhook", "alerts channel messages"],
  ],
  webhooks: [["imports", "Radarr and Sonarr webhooks", "connect token api key import upgrade rename sync"]],
  widget: [["homepage", "Homepage widget key", "api dashboard tile"]],
  account: [
    ["password", "Username and password", "login credentials change sign in"],
    ["local", "Local sign-in", "allow addresses network bypass authentication without password LAN"],
  ],
  agent: [["mcp", "MCP token", "assistant generate rotate access"]],
};

function findSettings(query: string) {
  const words = query
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean);
  if (!words.length) return [];
  return keys
    .flatMap((section) => {
      const [, detail, icon] = sections[section];
      return settingsIndex[section].flatMap(([key, title, keywords]) => {
        const text = `${detail} ${title} ${keywords}`.toLowerCase().replaceAll("-", " ");
        return words.every((word) => text.includes(word))
          ? [{ target: `#${section}/${key}`, title, detail, icon: Icons[icon]() }]
          : [];
      });
    })
    .sort(
      (a, b) =>
        Number(b.title.toLowerCase().includes(query.toLowerCase())) - Number(a.title.toLowerCase().includes(query.toLowerCase())),
    );
}

export function useSettingsSection(): SettingsSection {
  const section = useLocation().hash.slice(1).split("/")[0];
  return keys.find((key) => key === section) ?? "language";
}

export function SettingsLayout({
  section,
  dirty,
  children,
  setup,
}: {
  section: SettingsSection;
  dirty: (key: SettingsSection) => boolean;
  children: ReactNode;
  setup: ReactNode;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const panel = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLElement>(null);
  const [, heading, icon] = sections[section];
  useLayoutEffect(() => {
    const name = location.hash.split("/")[1];
    const target =
      name &&
      Array.from(panel.current?.querySelectorAll<HTMLElement>("[data-setting]") ?? []).find((el) => el.dataset.setting === name);
    if (!target) {
      top.current?.scrollIntoView({ block: "start" });
      return;
    }
    const detail = target.closest("details");
    if (detail) detail.open = true;
    target.classList.add("setting-found");
    const control = target.querySelector<HTMLElement>("input:not([disabled]), select:not([disabled]), button:not([disabled])");
    if (!control) target.tabIndex = -1;
    (control ?? target).focus({ preventScroll: true });
    target.scrollIntoView({ block: target.clientHeight > window.innerHeight * 0.65 ? "start" : "center" });
    const timer = setTimeout(() => target.classList.remove("setting-found"), 2400);
    return () => {
      clearTimeout(timer);
      target.classList.remove("setting-found");
    };
  }, [location.key, location.hash]);

  return (
    <section ref={top} className="collection preferences">
      <PageHead title="Settings">
        <QuickSearch
          label="Find a setting"
          placeholder="Find a setting…"
          empty="No settings match this search"
          find={findSettings}
          onPick={(hash) => navigate({ hash })}
        />
      </PageHead>
      {setup}
      <div className="prefs-grid">
        <nav aria-label="Settings sections" className="prefs-nav">
          {groups.map((group) => (
            <div key={group}>
              <h2>{group}</h2>
              {keys
                .filter((key) => sections[key][0] === group)
                .map((key) => (
                  <Link key={key} to={`#${key}`} aria-current={key === section ? "page" : undefined}>
                    {Icons[sections[key][2]]()} {sections[key][1]}
                    {dirty(key) && <i aria-label="Unsaved changes" />}
                  </Link>
                ))}
            </div>
          ))}
          <select aria-label="Settings section" value={section} onChange={(event) => navigate(`#${event.target.value}`)}>
            {groups.map((group) => (
              <optgroup key={group} label={group}>
                {keys
                  .filter((key) => sections[key][0] === group)
                  .map((key) => (
                    <option key={key} value={key}>
                      {sections[key][1]}
                      {dirty(key) && " •"}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </nav>
        <div className="prefs-panel" ref={panel}>
          <header className="prefs-heading">
            {Icons[icon]()}
            <h2>{heading}</h2>
            {dirty(section) && <span>Unsaved changes</span>}
          </header>
          {children}
        </div>
      </div>
    </section>
  );
}
