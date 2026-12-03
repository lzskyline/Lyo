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
        d="M7 4.5h4.5L14 7v7.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z"
        fill="var(--lyo-fg-on-accent)"
        opacity=".32"
      />
      <path
        d="M8 7.5a1 1 0 0 1 2 0v4h2a1 1 0 0 1 0 2H9a1 1 0 0 1-1-1Z"
        fill="var(--lyo-fg-on-accent)"
      />
    </svg>
  );
}
