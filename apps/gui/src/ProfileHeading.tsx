export function ProfileHeading({
  title,
  status,
  toggle,
}: {
  title: string;
  status?: string | undefined;
  toggle?:
    | {
        enabled: boolean;
        busy: boolean;
        onChange: () => void;
      }
    | undefined;
}) {
  return (
    <div className="profile-heading">
      <h3>{title}</h3>
      {status ? (
        <div className="profile-heading-controls">
          <span className="profile-state" role="status">
            {status}
          </span>
          {toggle ? (
            <button
              type="button"
              className="switch-button"
              role="switch"
              aria-label="Profile 采样"
              aria-checked={toggle.enabled}
              disabled={toggle.busy}
              onClick={toggle.onChange}
            >
              <span className="switch-track" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
