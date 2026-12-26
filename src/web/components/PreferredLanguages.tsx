import { languageCode, languageOptions } from "../../languages";
import { FIELD_CONTROL } from "../settings-copy";

type Choice = { preferredLanguage: string; additionalLanguages: string[] };
type Props = { preferredLanguage: string; additionalLanguages?: string[]; onChange: (choice: Choice) => void };
const options = languageOptions.map(({ code, name }) => <option key={code} value={code}>{name} ({code})</option>);

export function PreferredLanguages({ preferredLanguage, additionalLanguages = [], onChange }: Props) {
  function update(primary: string, additional: string[]) {
    onChange({ preferredLanguage: primary, additionalLanguages: additional.filter((code) => code !== primary) });
  }
  return (
    <div className="setting-row" data-setting="language">
      <div>
        <strong>Preferred languages</strong>
        <small className="block">Polisharr keeps audio and subtitles in each selected language. Choose your main language first.</small>
      </div>
      <div className="grid min-w-0 gap-2">
        <select className={FIELD_CONTROL} aria-label="Preferred language" value={preferredLanguage}
          onChange={(event) => update(event.target.value, additionalLanguages)}>
          {!languageCode(preferredLanguage) && <option disabled value={preferredLanguage}>Choose a language ({preferredLanguage})</option>}
          {options}
        </select>
        {additionalLanguages.map((code) => {
          const name = languageOptions.find((option) => option.code === code)?.name ?? code;
          return (
            <div key={code} className="flex items-center justify-between gap-2">
              <span>{name} ({code})</span>
              <button type="button" className="btn-secondary" aria-label={`Remove ${name}`}
                onClick={() => update(preferredLanguage, additionalLanguages.filter((lang) => lang !== code))}>Remove</button>
            </div>
          );
        })}
        <select className={FIELD_CONTROL} aria-label="Add language" value=""
          onChange={(event) => update(preferredLanguage, [...additionalLanguages, event.target.value])}>
          <option value="" disabled>Add language…</option>
          {options.filter(({ key }) => key && key !== preferredLanguage && !additionalLanguages.includes(key))}
        </select>
      </div>
    </div>
  );
}
