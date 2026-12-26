const { Inngest } = require("@vein-dev/sdk");
const { serve } = require("@vein-dev/sdk/next");

module.exports = (options) => serve(options(Inngest));
