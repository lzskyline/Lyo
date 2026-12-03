import { useId } from "react";

export function BrandMark() {
  const gradient = useId();
  return (
    <svg
      className="lyo-brand-mark"
      viewBox="0 0 20 20"
      width="20"
      height="20"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style={{ stopColor: "var(--lyo-brand-from)" }} />
          <stop offset="1" style={{ stopColor: "var(--lyo-brand-to)" }} />
        </linearGradient>
      </defs>
      <rect width="20" height="20" rx="4.5" fill={`url(#${gradient})`} />
      <path
        d="M8 5a1.5 1.5 0 0 1 1.5 1.5V12h3a1.5 1.5 0 0 1 0 3H8a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 8 5Z"
        fill="var(--lyo-fg-on-accent)"
      />
    </svg>
  );
}
