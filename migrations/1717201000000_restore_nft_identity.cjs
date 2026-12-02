/* eslint-disable camelcase */

// Restore the schema for existing deployments. Dropped values must be rebuilt from Ownable packages.
const removal = require('./1717198000000_remove_nft_identity.cjs');

exports.up = removal.down;
exports.down = removal.up;
