exports.up = (pgm) => {
  pgm.addColumns('ownable_records', {
    nft_deployment_block: { type: 'bigint' },
    nft_observed_block: { type: 'bigint' },
  });
  pgm.createIndex('ownable_records', ['nft_network', 'nft_deployment_block']);
};
exports.down = (pgm) => {
  pgm.dropIndex('ownable_records', ['nft_network', 'nft_deployment_block']);
  pgm.dropColumns('ownable_records', ['nft_deployment_block', 'nft_observed_block']);
};
