import { useEffect, useState } from "react";
import { api, type AlertSettings } from "../api";
import { FIELD_CONTROL } from "../settings-copy";
import { SettingSwitch } from "./SettingRow";
import { ActionNote } from "./ui";

const EMPTY_ALERTS: AlertSettings = {
  reviewReady: true,
  stillWaiting: true,
  jobFailed: true,
  directWrite: true,
  replaceWaiting: false,
  quietEnabled: false,
  quietStart: "23:00",
  quietEnd: "07:00",
  reminderTime: "08:00",
  reviewUrl: "",
  digestMinutes: 15,
  smtpHost: "",
  smtpPort: 587,
  smtpSecurity: "starttls",
  smtpUsername: "",
  smtpFrom: "",
  smtpTo: "",
  hasWebhookUrl: false,
  hasWebhookToken: false,
  hasSmtpPassword: false,
  hasDiscordWebhook: false,
  lastError: null,
};

const EVENTS: Array<{ key: "reviewReady" | "stillWaiting" | "jobFailed" | "directWrite" | "replaceWaiting"; label: string }> = [
  { key: "reviewReady", label: "Tell me when a finished file is waiting in Review" },
  { key: "stillWaiting", label: "Remind me once a day while Review still has files" },
  { key: "jobFailed", label: "Tell me when a job fails" },
  { key: "directWrite", label: "Tell me when a direct write has replaced a library file" },
  { key: "replaceWaiting", label: "Tell me when Keep or a direct write is waiting for playback to end" },
];

type NoticeLocation = "save" | "webhook" | "email" | "discord" | "clear";

export function NotificationSettings({
  alerts = EMPTY_ALERTS,
  onSaved,
  onDirty,
}: {
  alerts?: AlertSettings;
  onSaved: () => void;
  onDirty?: (dirty: boolean) => void;
}) {
  const [draft, setDraft] = useState<Partial<AlertSettings>>({});
  const prefs = { ...alerts, ...draft };
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookToken, setWebhookToken] = useState("");
  const [smtpPassword, setSmtpPassword] = useState("");
  const [discordUrl, setDiscordUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [noticeLocation, setNoticeLocation] = useState<NoticeLocation>("save");
  const [note, setNote] = useState<{ tone: "ok" | "bad"; text: string } | null>(null);

  const dirty = Boolean(
    webhookUrl ||
    webhookToken ||
    smtpPassword ||
    discordUrl ||
    (Object.keys(draft) as (keyof AlertSettings)[]).some((key) => alerts[key] !== draft[key]),
  );
  useEffect(() => {
    onDirty?.(dirty);
  }, [dirty, onDirty]);

  function patch(next: Partial<AlertSettings>) {
    setDraft({ ...draft, ...next });
  }

  function feedback(place: NoticeLocation) {
    return note && noticeLocation === place ? <ActionNote tone={note.tone}>{note.text}</ActionNote> : null;
  }

  async function run(place: NoticeLocation, work: () => Promise<void>, fallback: string) {
    setNoticeLocation(place);
    setBusy(true);
    setNote(null);
    try {
      await work();
    } catch (error) {
      setNote({ tone: "bad", text: error instanceof Error ? error.message : fallback });
      await onSaved();
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    await run(
      "save",
      async () => {
        const body: Record<string, unknown> = {
          reviewReady: prefs.reviewReady,
          stillWaiting: prefs.stillWaiting,
          jobFailed: prefs.jobFailed,
          directWrite: prefs.directWrite,
          replaceWaiting: prefs.replaceWaiting,
          quietEnabled: prefs.quietEnabled,
          quietStart: prefs.quietStart,
          quietEnd: prefs.quietEnd,
          reminderTime: prefs.reminderTime,
          reviewUrl: prefs.reviewUrl.trim(),
          digestMinutes: prefs.digestMinutes,
          smtpHost: prefs.smtpHost.trim(),
          smtpPort: prefs.smtpPort,
          smtpSecurity: prefs.smtpSecurity,
          smtpUsername: prefs.smtpUsername,
          smtpFrom: prefs.smtpFrom.trim(),
          smtpTo: prefs.smtpTo.trim(),
        };
        if (webhookUrl.trim()) body.webhookUrl = webhookUrl.trim();
        if (webhookToken.trim()) body.webhookToken = webhookToken.trim();
        if (smtpPassword) body.smtpPassword = smtpPassword;
        if (discordUrl.trim()) body.discordUrl = discordUrl.trim();
        await api.saveSettings({ alerts: body });
        await onSaved();
        setDraft({});
        setWebhookUrl("");
        setWebhookToken("");
        setSmtpPassword("");
        setDiscordUrl("");
        setNote({ tone: "ok", text: "Notifications saved." });
      },
      "Notifications could not be saved.",
    );
  }

  async function sendTest() {
    await run(
      "webhook",
      async () => {
        await api.testAlert();
        setNote({ tone: "ok", text: "Test message sent." });
        await onSaved();
      },
      "The test message could not be sent.",
    );
  }

  async function sendTestEmail() {
    await run(
      "email",
      async () => {
        await api.testAlertEmail();
        setNote({ tone: "ok", text: "Test email sent." });
        await onSaved();
      },
      "The test email could not be sent.",
    );
  }

  async function sendTestDiscord() {
    await run(
      "discord",
      async () => {
        await api.testAlertDiscord();
        setNote({ tone: "ok", text: "Test Discord message sent." });
        await onSaved();
      },
      "The Discord test could not be sent.",
    );
  }

  async function clearWebhook() {
    await run(
      "clear",
      async () => {
        await api.saveSettings({ alerts: { webhookUrl: "", webhookToken: "", discordUrl: "" } });
        setWebhookUrl("");
        setWebhookToken("");
        setDiscordUrl("");
        setNote({ tone: "ok", text: "Saved webhooks cleared." });
        await onSaved();
      },
      "The saved webhook could not be cleared.",
    );
  }

  return (
    <fieldset className="alert-preferences" disabled={busy} onChange={() => setNote(null)}>
      <div className="prefs-block" data-setting="events">
        <h3>When to Notify Me</h3>
        {EVENTS.map((event) => (
          <SettingSwitch
            key={event.key}
            label={event.label}
            value={prefs[event.key]}
            onChange={(checked) => patch({ [event.key]: checked })}
          />
        ))}
      </div>
      <div className="prefs-block" data-setting="timing">
        <h3>Reminders &amp; Quiet Hours</h3>
        <p>
          Use the address you open in your browser for the Review link. The digest groups finished files into one message. Each new
          finish restarts the timer.
        </p>
        <label className="block space-y-1.5 text-sm">
          <span className="flex items-center gap-1 font-medium text-muted">Review link</span>
          <input
            className={FIELD_CONTROL}
            value={prefs.reviewUrl}
            placeholder="http://192.168.1.10:7373"
            onChange={(event) => patch({ reviewUrl: event.target.value })}
          />
        </label>
        <div className="prefs-pair">
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium text-muted">Daily reminder</span>
            <input
              className={FIELD_CONTROL}
              type="time"
              value={prefs.reminderTime}
              onChange={(event) => patch({ reminderTime: event.target.value })}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span className="flex items-center gap-1 font-medium text-muted">Digest window (minutes)</span>
            <input
              className={FIELD_CONTROL}
              type="number"
              min={1}
              max={120}
              value={prefs.digestMinutes}
              onChange={(event) => patch({ digestMinutes: Number(event.target.value) })}
            />
          </label>
        </div>

        <SettingSwitch
          name="quiet"
          label="Hold messages during quiet hours"
          help="Deliver waiting messages when quiet hours end. Encoding has its own schedule."
          value={prefs.quietEnabled}
          onChange={(quietEnabled) => patch({ quietEnabled })}
        />
        <div className="prefs-pair">
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium text-muted">Quiet hours start</span>
            <input
              className={FIELD_CONTROL}
              type="time"
              disabled={!prefs.quietEnabled}
              value={prefs.quietStart}
              onChange={(event) => patch({ quietStart: event.target.value })}
            />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium text-muted">Quiet hours end</span>
            <input
              className={FIELD_CONTROL}
              type="time"
              disabled={!prefs.quietEnabled}
              value={prefs.quietEnd}
              onChange={(event) => patch({ quietEnd: event.target.value })}
            />
          </label>
        </div>
      </div>
      <div className="prefs-block">
        <h3>Delivery Methods</h3>
        <p>Leave secret fields blank to keep saved credentials. Tests use your saved settings.</p>
        <details className="setting-more">
          <summary>
            Webhook <span>{alerts.hasWebhookUrl ? "Saved" : "Set up"}</span>
          </summary>
          <div className="delivery" data-setting="hook">
            <p>
              A webhook is a web address that receives a message. Use a private address from a service like Home Assistant or ntfy.
            </p>
            <label className="block space-y-1.5 text-sm">
              <span className="flex items-center gap-1 font-medium text-muted">Webhook URL</span>
              <input
                className={FIELD_CONTROL}
                type="password"
                autoComplete="off"
                value={webhookUrl}
                placeholder={alerts.hasWebhookUrl ? "A webhook address is saved" : "https://example.test/hook"}
                onChange={(event) => setWebhookUrl(event.target.value)}
              />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium text-muted">Webhook token</span>
              <input
                className={FIELD_CONTROL}
                type="password"
                value={webhookToken}
                placeholder={alerts.hasWebhookToken ? "A token is saved" : "Optional"}
                onChange={(event) => setWebhookToken(event.target.value)}
                autoComplete="off"
              />
            </label>

            <button className="btn-secondary" type="button" onClick={() => void sendTest()}>
              Send test
            </button>
            {feedback("webhook")}
          </div>
        </details>
        <details className="setting-more">
          <summary>
            Email <span>{alerts.smtpHost ? "Saved" : "Set up"}</span>
          </summary>
          <div className="delivery" data-setting="email">
            <p>
              Use your email provider’s SMTP server and an app password. STARTTLS usually uses port 587. Implicit TLS usually uses port
              465.
            </p>
            <div className="prefs-pair">
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium text-muted">Mail server</span>
                <input
                  className={FIELD_CONTROL}
                  value={prefs.smtpHost}
                  placeholder="smtp.example.com"
                  onChange={(event) => patch({ smtpHost: event.target.value })}
                />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium text-muted">Port</span>
                <input
                  className={FIELD_CONTROL}
                  type="number"
                  min={1}
                  max={65535}
                  value={prefs.smtpPort}
                  onChange={(event) => patch({ smtpPort: Number(event.target.value) })}
                />
              </label>
            </div>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium text-muted">Security</span>
              <select
                className={FIELD_CONTROL}
                value={prefs.smtpSecurity}
                onChange={(event) => {
                  const smtpSecurity = event.target.value === "tls" ? "tls" : "starttls";
                  const smtpPort =
                    smtpSecurity === "tls"
                      ? prefs.smtpPort === 587
                        ? 465
                        : prefs.smtpPort
                      : prefs.smtpPort === 465
                        ? 587
                        : prefs.smtpPort;
                  patch({ smtpSecurity, smtpPort });
                }}
              >
                <option value="starttls">STARTTLS</option>
                <option value="tls">Implicit TLS</option>
              </select>
            </label>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium text-muted">Username</span>
              <input
                className={FIELD_CONTROL}
                value={prefs.smtpUsername}
                onChange={(event) => patch({ smtpUsername: event.target.value })}
                autoComplete="off"
              />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium text-muted">Password</span>
              <input
                className={FIELD_CONTROL}
                type="password"
                value={smtpPassword}
                placeholder={alerts.hasSmtpPassword ? "A password is saved" : "App password"}
                onChange={(event) => setSmtpPassword(event.target.value)}
                autoComplete="new-password"
              />
            </label>
            <div className="prefs-pair">
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium text-muted">From</span>
                <input
                  className={FIELD_CONTROL}
                  value={prefs.smtpFrom}
                  placeholder="polisharr@example.com"
                  onChange={(event) => patch({ smtpFrom: event.target.value })}
                />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium text-muted">To</span>
                <input
                  className={FIELD_CONTROL}
                  value={prefs.smtpTo}
                  placeholder="you@example.com"
                  onChange={(event) => patch({ smtpTo: event.target.value })}
                />
              </label>
            </div>

            <button className="btn-secondary" type="button" onClick={() => void sendTestEmail()}>
              Send test email
            </button>
            {feedback("email")}
          </div>
        </details>
        <details className="setting-more">
          <summary>
            Discord <span>{alerts.hasDiscordWebhook ? "Saved" : "Set up"}</span>
          </summary>
          <div className="delivery" data-setting="discord">
            <p>In your Discord channel, open Integrations, select Webhooks and create a webhook. Paste its address below.</p>
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium text-muted">Discord webhook</span>
              <input
                className={FIELD_CONTROL}
                type="password"
                value={discordUrl}
                placeholder={alerts.hasDiscordWebhook ? "A Discord webhook is saved" : "https://discord.com/api/webhooks/…"}
                onChange={(event) => setDiscordUrl(event.target.value)}
                autoComplete="off"
              />
            </label>

            <button className="btn-secondary" type="button" onClick={() => void sendTestDiscord()}>
              Send Discord test
            </button>
            {feedback("discord")}
          </div>
        </details>
        {alerts.lastError && <p className="form-error">{alerts.lastError}</p>}
        {(alerts.hasWebhookUrl || alerts.hasWebhookToken || alerts.hasDiscordWebhook) && (
          <button
            className="btn-secondary danger"
            type="button"
            onClick={() => {
              if (window.confirm("Clear the saved webhook, token and Discord webhook?")) void clearWebhook();
            }}
          >
            Clear saved webhooks
          </button>
        )}
        {feedback("clear")}
      </div>
      <div className="prefs-actions">
        {feedback("save")}
        <div className="button-row">
          {dirty && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setDraft({});
                setWebhookUrl("");
                setWebhookToken("");
                setSmtpPassword("");
                setDiscordUrl("");
                setNote(null);
              }}
            >
              Discard changes
            </button>
          )}
          <button className="btn" type="button" onClick={() => void save()}>
            Save notifications
          </button>
        </div>
      </div>
    </fieldset>
  );
}
