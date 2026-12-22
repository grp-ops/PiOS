type Band = {
  isa?: {
    icon?: string;
    label?: string;
    slug?: string;
    progress?: string;
  } | null;
} | null;

export function isaStatus(band: Band): string | undefined {
  const isa = band?.isa;
  return isa?.slug
    ? `${isa.icon ?? ""} ${isa.label ?? ""} · ${isa.slug} ${isa.progress ?? ""}`.trim()
    : undefined;
}
