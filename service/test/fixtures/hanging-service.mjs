// A service whose confirmation never answers, so a test can kill it in the middle of a request.
import { FakeSource, serve } from "../helpers.mjs";

const service = await serve(
  new FakeSource(() => {
    console.log("CONFIRMING");
    return new Promise(() => {});
  }),
);
console.log(`LISTENING ${await service.app.getUrl()}`);
