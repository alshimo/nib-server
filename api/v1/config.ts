import { serve } from "../../src/service";

export function GET(request: Request): Promise<Response> {
  return serve("config", request);
}
