import { json, preflight, protectedResourceMetadata } from "../../../../lib/oauth";

export function GET(request: Request) {
  return json(protectedResourceMetadata(request));
}

export const OPTIONS = preflight;
