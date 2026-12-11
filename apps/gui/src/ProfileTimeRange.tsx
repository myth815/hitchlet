import { useId } from "react";

export type ProfileTimeRange = Readonly<{
  value: number;
  onChange: (windowMs: number) => void;
}>;

const windows = [
  [300_000, "近 5 分钟"],
  [3_600_000, "近 1 小时"],
  [86_400_000, "近 24 小时"],
  [604_800_000, "近 7 天"],
] as const;
const leaseWindows = [...windows, [2_592_000_000, "近 30 天"]] as const;

/** Selects one history window through a compact, keyboard-accessible tab bar. */
export function ProfileTimeRangeTabs({
  value,
  onChange,
  allowThirtyDays = false,
}: ProfileTimeRange & { readonly allowThirtyDays?: boolean }) {
  const group = useId();
  return (
    <div
      className="profile-time-range"
      role="radiogroup"
      aria-labelledby={group + "-label"}
    >
      <span className="profile-time-range-label" id={group + "-label"}>
        时间范围
      </span>
      <div className="profile-time-range-options">
        {(allowThirtyDays ? leaseWindows : windows).map(([ms, label]) => (
          <label key={ms}>
            <input
              type="radio"
              name={group}
              value={ms}
              checked={value === ms}
              onChange={() => onChange(ms)}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
