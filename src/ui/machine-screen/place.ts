import { PhoneSettings } from "@/types/host-protocol";

type Place = NonNullable<PhoneSettings["location"]>;

/** Reads a place the way maps copy it, like 52.52, 13.405. */
export function parsePlace(text: string): Place | undefined {
  const parts = text.trim().split(/\s*[,\s]\s*/);
  if (parts.length !== 2 || parts.includes("")) return undefined;
  const [latitude, longitude] = parts.map(Number);
  const read = PhoneSettings.shape.location.safeParse({ latitude, longitude });
  return read.data;
}

export const placeText = (place?: Place) =>
  place ? `${place.latitude}, ${place.longitude}` : "";
