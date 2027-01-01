// SPDX-License-Identifier: AGPL-3.0-or-later
// A call's times, for the layers above the database, which don't import db/ (design §4).
export { type Measured, measure, part } from "../db/timing.ts";
