/** Limit each query to the range supported by the configured RPC provider. */
export function indexerLogBlockRange(): bigint {
  const value = process.env.INDEXER_LOG_BLOCK_RANGE ?? '2000';
  if (!/^[1-9][0-9]*$/.test(value) || BigInt(value) > 2000n) {
    throw new Error('INDEXER_LOG_BLOCK_RANGE must be between 1 and 2000');
  }
  return BigInt(value);
}
