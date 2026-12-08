import { serve } from "../../src/service";

export function POST(request: Request): Promise<Response> {
  return serve("chat", request);
}
