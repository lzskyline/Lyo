import {
  type IconDef,
  type IconName,
  iconMarkup,
  iconPaths,
} from "../../design-tokens/src/icons";

export type { IconName };

export function Icon({
  name,
  size = 16,
  className,
  filled = false,
}: {
  name: IconName;
  size?: number;
  className?: string;
  filled?: boolean;
}) {
  const definition = iconPaths[name] as unknown as IconDef;
  const d = typeof definition === "string" ? definition : definition.d;
  const isFilled =
    filled || (typeof definition !== "string" && definition.fill);
  return (
    <svg
      className={className ? `lyo-icon ${className}` : "lyo-icon"}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill={isFilled ? "currentColor" : "none"}
      stroke={isFilled ? "none" : "currentColor"}
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={d} />
    </svg>
  );
}

export function createIconElement(name: IconName, size = 16): SVGElement {
  const template = document.createElement("template");
  template.innerHTML = iconMarkup(name, size);
  return template.content.firstElementChild as SVGElement;
}
