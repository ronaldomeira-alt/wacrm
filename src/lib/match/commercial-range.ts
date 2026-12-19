// 0 é o marcador interno de ausência nas projeções numéricas legadas.
function price(v: unknown): number {
  if (typeof v !== 'number' && typeof v !== 'string') return 0;
  const s = String(v).trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) return 0;
  return Number.isFinite(Number(s)) ? Number(s) : 0;
}
export function bounds(low: unknown, high: unknown) {
  const priceMin = price(low);
  const max = price(high);
  return {priceMin, priceMax: priceMin > 0 && max >= priceMin ? max : 0};
}
export function inventoryBounds(raw: Record<string, unknown>) {
  const range = raw.price_range as {min?:unknown; max?:unknown} | null;
  if (raw.commercial_mode === 'informativo') return bounds(0,0);
  if (!Array.isArray(raw.units) || !raw.units.length)
    return bounds(raw.price ?? raw.price_from ?? raw.preco_a_partir_de ?? range?.min, range?.max ?? raw.price_to);
  let min = 0, max = 0, complete = true;
  for (const unit of raw.units) {
    const status = String(unit?.status ?? '').trim().toLowerCase();
    if (!['disponível','disponivel','available','ativo','active'].includes(status)) continue;
    const value = price(unit.preco ?? unit.price);
    if (!value) {complete = false; continue;}
    min = min ? Math.min(min, value) : value;
    max = Math.max(max,value);
  }
  return bounds(min,complete ? max : 0);
}
