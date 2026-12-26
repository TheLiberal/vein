import { Inngest } from "@vein-dev/sdk";
import { serve } from "@vein-dev/sdk/next";
import { options } from "../../../options.js";

export const { GET, POST, PUT } = serve(options(Inngest));
