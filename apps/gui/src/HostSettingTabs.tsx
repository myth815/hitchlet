import { useId } from "react";

/** Mutually exclusive device settings, with native arrow-key selection. */
export function HostSettingTabs<T extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly (readonly [T, string])[];
  readonly value: T;
  readonly disabled: boolean;
  readonly onChange: (value: T) => void;
}) {
  const group = useId();
  return (
    <div className="host-setting-row" role="radiogroup" aria-labelledby={group}>
      <span id={group}>{label}</span>
      <div className="host-setting-tabs">
        {options.map(([option, title]) => (
          <label key={option}>
            <input
              type="radio"
              name={group}
              value={option}
              checked={value === option}
              disabled={disabled}
              onChange={() => onChange(option)}
            />
            <span>{title}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
