import { authorizationServerMetadata, json, preflight } from "../../../../lib/oauth";

export function GET(request: Request) {
  return json(authorizationServerMetadata(request));
}

export const OPTIONS = preflight;
