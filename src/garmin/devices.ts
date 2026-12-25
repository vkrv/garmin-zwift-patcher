/**
 * Curated list of popular Garmin devices and their FIT SDK product IDs
 * (from the Garmin FIT SDK profile, "garmin_product").
 *
 * Product IDs are only a convenience for the preset picker: the most reliable
 * way to get the exact product/serial/firmware is auto-detection from one of the
 * user's own native Garmin activities.
 */
export interface GarminDevicePreset {
  name: string;
  product: number;
  category: 'watch' | 'edge';
}

export const GARMIN_DEVICE_PRESETS: GarminDevicePreset[] = [
  { name: 'fēnix 7S', product: 3905, category: 'watch' },
  { name: 'fēnix 7 / 7 Solar', product: 3906, category: 'watch' },
  { name: 'fēnix 7X', product: 3907, category: 'watch' },
  { name: 'fēnix 7S Pro Solar', product: 4374, category: 'watch' },
  { name: 'fēnix 7 Pro Solar', product: 4375, category: 'watch' },
  { name: 'fēnix 7X Pro Solar', product: 4376, category: 'watch' },
  { name: 'fēnix 8 Solar (47 mm)', product: 4532, category: 'watch' },
  { name: 'fēnix 8 Solar (51 mm)', product: 4533, category: 'watch' },
  { name: 'fēnix 8 (43 mm)', product: 4534, category: 'watch' },
  { name: 'fēnix 8 (47/51 mm)', product: 4536, category: 'watch' },
  { name: 'fēnix 8 Pro', product: 4631, category: 'watch' },
  { name: 'epix (Gen 2)', product: 3943, category: 'watch' },
  { name: 'epix Pro (Gen 2) 42 mm', product: 4312, category: 'watch' },
  { name: 'epix Pro (Gen 2) 47 mm', product: 4313, category: 'watch' },
  { name: 'epix Pro (Gen 2) 51 mm', product: 4314, category: 'watch' },
  { name: 'Forerunner 255 Music', product: 3990, category: 'watch' },
  { name: 'Forerunner 255S Music', product: 3991, category: 'watch' },
  { name: 'Forerunner 255', product: 3992, category: 'watch' },
  { name: 'Forerunner 255S', product: 3993, category: 'watch' },
  { name: 'Forerunner 265', product: 4257, category: 'watch' },
  { name: 'Forerunner 265S', product: 4258, category: 'watch' },
  { name: 'Forerunner 955', product: 4024, category: 'watch' },
  { name: 'Forerunner 965', product: 4315, category: 'watch' },
  { name: 'Instinct 2', product: 3888, category: 'watch' },
  { name: 'Instinct 2S', product: 3889, category: 'watch' },
  { name: 'Instinct 2X', product: 4394, category: 'watch' },
  { name: 'Instinct 3 Solar (45 mm)', product: 4585, category: 'watch' },
  { name: 'Instinct 3 Solar (50 mm)', product: 4759, category: 'watch' },
  { name: 'Instinct 3 AMOLED (45 mm)', product: 4586, category: 'watch' },
  { name: 'Instinct 3 AMOLED (50 mm)', product: 4587, category: 'watch' },
  { name: 'Venu 3', product: 4260, category: 'watch' },
  { name: 'Venu 3S', product: 4261, category: 'watch' },
  { name: 'vívoactive 5', product: 4426, category: 'watch' },
  { name: 'Edge 530', product: 3121, category: 'edge' },
  { name: 'Edge 830', product: 3122, category: 'edge' },
  { name: 'Edge 540', product: 4061, category: 'edge' },
  { name: 'Edge 840', product: 4062, category: 'edge' },
  { name: 'Edge 1040', product: 3843, category: 'edge' },
  { name: 'Edge 1050', product: 4440, category: 'edge' },
];

export function presetName(product: number | null | undefined): string | null {
  if (product === null || product === undefined) return null;
  return GARMIN_DEVICE_PRESETS.find((p) => p.product === product)?.name ?? null;
}
