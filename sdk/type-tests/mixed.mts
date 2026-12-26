import { Inngest } from "@vein-dev/sdk";
import next = require("@vein-dev/sdk/next");
import sdk = require("@vein-dev/sdk");
import { serve } from "@vein-dev/sdk/next";

const esm = new Inngest({ id: "esm" });
const cjs = new sdk.Inngest({ id: "cjs" });
next.serve({ client: esm, functions: [esm.createFunction({ id: "task" }, { event: "go" }, () => 1)] });
serve({ client: cjs, functions: [cjs.createFunction({ id: "task" }, { event: "go" }, () => 1)] });

import fastifyPlugin from "@vein-dev/sdk/fastify";
fastifyPlugin({ route() {} }, { client: esm, functions: [] }, () => {});
