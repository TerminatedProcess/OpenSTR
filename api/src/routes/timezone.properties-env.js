// Jest environment that lets a test change the server timezone. A test's own `process.env` is a
// copy, so assigning TZ there does nothing; this runs outside the sandbox, where it takes effect.
const NodeEnvironment = require('jest-environment-node').TestEnvironment;

module.exports = class TimezoneEnvironment extends NodeEnvironment {
  constructor(config, context) {
    super(config, context);
    this.originalTz = process.env.TZ;
    this.global.setServerTimezone = (tz) => { process.env.TZ = tz; };
  }

  async teardown() {
    if (this.originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = this.originalTz;
    await super.teardown();
  }
};
