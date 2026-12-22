import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interface, Log } from 'ethers';
import { ConfigService, IndexerSlotConfig } from '../common/config/config.service';
import { HubStateRepository, type IndexerCursorState } from '../persistence/repos/hub-state.repository';
import { OwnableTransportService } from '../ownable/ownable-transport.service';
import { EVM_RPC_PROVIDER_FACTORY, type EvmRpcProviderFactory } from './indexer.tokens';
import { OwnableService } from '../ownable/ownable.service';
import { indexerLogBlockRange } from './log-block-range';

const ANCHOR_CURSOR_NAME = 'anchor-public-events';

const ANCHOR_EVENT_ABI = [
  'event Anchored(bytes32 indexed key, bytes32 value, address indexed sender, uint64 timestamp)',
  'event PublicEvent(bytes32 indexed subjectId, address indexed source, string eventType, bytes data, uint64 timestamp)',
] as const;

type NormalizedIndexedEvent = {
  eventKind: 'anchor' | 'public';
  slotName: 'testnet' | 'mainnet';
  chainId: string;
  anchorContractAddress: string;
  blockNumber: bigint;
  blockHash: string;
  transactionHash: string;
  transactionIndex: number;
  logIndex: number;
  eventName: string;
  cid: string | null;
  ownerAddress: string | null;
  subjectId: string | null;
  sourceAddress: string | null;
  eventType: string | null;
  dataHex: string | null;
  eventTimestamp: bigint | null;
  payloadJson: unknown;
};

@Injectable()
export class IndexerService {
  private readonly logger = new Logger(IndexerService.name);
  private readonly eventIface = new Interface([...ANCHOR_EVENT_ABI]);

  constructor(
    private readonly configService: ConfigService,
    private readonly hubStateRepository: HubStateRepository,
    private readonly ownableTransport: OwnableTransportService,
    private readonly ownableService: OwnableService,
    @Inject(EVM_RPC_PROVIDER_FACTORY) private readonly providerFactory: EvmRpcProviderFactory,
  ) {}

  async runAllSlots(): Promise<void> {
    const slots = this.configService.getEnabledIndexerSlots();
    const failures: unknown[] = [];
    for (const slot of slots) {
      try {
        await this.runSlot(slot);
      } catch (error) {
        failures.push(error);
        const detail = error instanceof Error ? error.stack ?? error.message : String(error);
        this.logger.error(`Slot ${slot.slotName} failed: ${detail}`);
      }
    }

    if (failures.length > 0) {
      throw new AggregateError(failures, `${failures.length} configured indexer slot(s) failed`);
    }
  }

  async runSlot(slot: IndexerSlotConfig): Promise<void> {
    await this.ownableService.promoteQuarantinedUploads();
    const cursor = await this.hubStateRepository.getIndexerCursor(
      slot.slotName,
      ANCHOR_CURSOR_NAME,
      slot.chainId,
      slot.anchorContractAddress,
    );
    const fromBlock = this.resolveFromBlock(slot, cursor);
    const provider = this.providerFactory(slot);
    await this.assertProviderChainId(provider, slot);
    const head = await provider.getBlockNumber();
    const toBlock = BigInt(head);
    await this.ownableService.indexNftTransfers({
      ...slot, slug: slot.slotName === 'testnet' ? 'base-sepolia' : 'base', caip2: `eip155:${slot.chainId}`,
    }, toBlock);
    if (fromBlock > toBlock) {
      this.logger.log(`Slot ${slot.slotName}: no new blocks (from=${fromBlock.toString()}, head=${toBlock.toString()})`);
      await this.ownableService.promoteQuarantinedUploads();
      return;
    }

    const logBlockRange = indexerLogBlockRange();
    for (let windowFrom = fromBlock; windowFrom <= toBlock; windowFrom += logBlockRange) {
      const windowTo = windowFrom + logBlockRange - 1n <= toBlock ? windowFrom + logBlockRange - 1n : toBlock;
      const rawLogs = await provider.getLogs({
        address: slot.anchorContractAddress,
        fromBlock: Number(windowFrom),
        toBlock: Number(windowTo),
      });
      const normalized = this.normalizeLogs(rawLogs, slot);

      await this.persistWindow(slot, windowTo, normalized);
      await this.ownableService.promoteQuarantinedUploads();
      this.publishPublicEvents(normalized);

      const anchorEventCount = normalized.filter((event) => event.eventKind === 'anchor').length;
      const publicEventCount = normalized.length - anchorEventCount;
      this.logger.log(
        `Slot ${slot.slotName}: indexed ${normalized.length} logs (${anchorEventCount} anchor, ${publicEventCount} public) from block ${windowFrom.toString()} to ${windowTo.toString()}`,
      );
    }
    await this.ownableService.promoteQuarantinedUploads();
  }

  private async assertProviderChainId(provider: ReturnType<EvmRpcProviderFactory>, slot: IndexerSlotConfig): Promise<void> {
    const network = await provider.getNetwork();
    const expectedChainId = BigInt(slot.chainId);
    if (network.chainId !== expectedChainId) {
      throw new Error(
        `Indexer RPC chain ID mismatch for ${slot.slotName}: expected ${expectedChainId.toString()}, received ${network.chainId.toString()}`,
      );
    }
  }

  private async persistWindow(
    slot: IndexerSlotConfig,
    windowTo: bigint,
    normalized: NormalizedIndexedEvent[],
  ): Promise<void> {
    const anchorEvents = normalized.filter((event) => event.eventKind === 'anchor');
    const publicEvents = normalized.filter((event) => event.eventKind === 'public');
    const tail = normalized.at(-1) ?? null;

    await this.hubStateRepository.withIndexerPersistenceTransaction({
      slotName: slot.slotName,
      cursorName: ANCHOR_CURSOR_NAME,
      chainId: slot.chainId,
      anchorContractAddress: slot.anchorContractAddress,
      nextFromBlock: windowTo + 1n,
      lastScannedBlock: windowTo,
      lastScannedTxHash: tail?.transactionHash ?? null,
      lastScannedTxIndex: tail?.transactionIndex ?? null,
      lastScannedLogIndex: tail?.logIndex ?? null,
      anchorEvents: anchorEvents.map((event) => ({
        slotName: event.slotName,
        chainId: event.chainId,
        anchorContractAddress: event.anchorContractAddress,
        blockNumber: event.blockNumber,
        blockHash: event.blockHash,
        transactionHash: event.transactionHash,
        transactionIndex: event.transactionIndex,
        logIndex: event.logIndex,
        eventName: event.eventName,
        cid: event.cid,
        ownerAddress: event.ownerAddress,
        payloadJson: event.payloadJson,
      })),
      publicEvents: publicEvents.map((event) => ({
        slotName: event.slotName,
        chainId: event.chainId,
        anchorContractAddress: event.anchorContractAddress,
        blockNumber: event.blockNumber,
        blockHash: event.blockHash,
        transactionHash: event.transactionHash,
        transactionIndex: event.transactionIndex,
        logIndex: event.logIndex,
        eventName: event.eventName,
        subjectId: event.subjectId,
        sourceAddress: event.sourceAddress,
        eventType: event.eventType,
        dataHex: event.dataHex,
        eventTimestamp: event.eventTimestamp,
        payloadJson: event.payloadJson,
      })),
    });
  }

  private publishPublicEvents(normalized: NormalizedIndexedEvent[]): void {
    for (const event of normalized) {
      if (event.eventKind !== 'public') {
        continue;
      }
      if (!event.subjectId || !event.sourceAddress || !event.eventType || !event.dataHex) {
        continue;
      }
      this.ownableTransport.publishPublicEvent({
        subjectId: event.subjectId,
        slotName: event.slotName,
        chainId: event.chainId,
        anchorContractAddress: event.anchorContractAddress.toLowerCase(),
        publicEvent: {
          source: event.sourceAddress,
          eventType: event.eventType,
          data: event.dataHex,
          blockNumber: Number(event.blockNumber),
          transactionHash: event.transactionHash,
          transactionIndex: event.transactionIndex,
          logIndex: event.logIndex,
          timestamp: event.eventTimestamp ? Number(event.eventTimestamp) : undefined,
        },
      });
    }
  }

  private resolveFromBlock(slot: IndexerSlotConfig, cursor: IndexerCursorState | null): bigint {
    if (!cursor) {
      return slot.anchorStartBlock;
    }

    if (
      cursor.slotName !== slot.slotName ||
      cursor.chainId !== slot.chainId ||
      cursor.anchorContractAddress.toLowerCase() !== slot.anchorContractAddress.toLowerCase()
    ) {
      return slot.anchorStartBlock;
    }

    const lastCommittedBlock = cursor.nextFromBlock - 1n;
    if (slot.anchorStartBlock > lastCommittedBlock) {
      throw new Error(
        `Invalid ${slot.slotName} anchor start block ${slot.anchorStartBlock.toString()}: it is above the last committed processed block ${lastCommittedBlock.toString()}`,
      );
    }

    return cursor.nextFromBlock;
  }

  private normalizeLogs(logs: Log[], slot: IndexerSlotConfig): NormalizedIndexedEvent[] {
    const events: NormalizedIndexedEvent[] = [];

    for (const log of logs) {
      let parsed;
      try {
        parsed = this.eventIface.parseLog(log);
      } catch {
        continue;
      }

      if (!parsed) {
        continue;
      }

      const eventKind = parsed.name === 'Anchored' ? 'anchor' : parsed.name === 'PublicEvent' ? 'public' : null;
      if (!eventKind) {
        continue;
      }

      const anchorKey = eventKind === 'anchor' ? this.asNullableString(parsed.args.key)?.toLowerCase() ?? null : null;
      const anchorValue = eventKind === 'anchor' ? this.asNullableString(parsed.args.value)?.toLowerCase() ?? null : null;
      const ownerAddress = eventKind === 'anchor' ? this.asNullableString(parsed.args.sender)?.toLowerCase() ?? null : null;
      const subjectId = eventKind === 'public' ? this.asNullableString(parsed.args.subjectId)?.toLowerCase() ?? null : null;
      const sourceAddress = eventKind === 'public' ? this.asNullableString(parsed.args.source)?.toLowerCase() ?? null : null;
      const eventType = eventKind === 'public' ? this.asNullableString(parsed.args.eventType) : null;
      const dataHex = eventKind === 'public' ? this.asNullableString(parsed.args.data)?.toLowerCase() ?? null : null;
      const rawTimestamp = parsed.args.timestamp;
      const eventTimestamp =
        rawTimestamp === null || rawTimestamp === undefined
          ? null
          : typeof rawTimestamp === 'bigint'
            ? rawTimestamp
            : BigInt(String(rawTimestamp));

      events.push({
        eventKind,
        slotName: slot.slotName,
        chainId: slot.chainId,
        anchorContractAddress: slot.anchorContractAddress,
        blockNumber: BigInt(log.blockNumber),
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
        transactionIndex: log.transactionIndex,
        logIndex: log.index,
        eventName: parsed.name,
        cid: null,
        ownerAddress,
        subjectId,
        sourceAddress,
        eventType,
        dataHex,
        eventTimestamp,
        payloadJson:
          eventKind === 'public'
            ? {
                subjectId,
                source: sourceAddress,
                eventType,
                data: dataHex,
                timestamp: eventTimestamp?.toString() ?? null,
              }
            : {
                key: anchorKey,
                value: anchorValue,
                ownerAddress,
                timestamp: eventTimestamp?.toString() ?? null,
              },
      });
    }

    return events.sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) {
        return a.blockNumber < b.blockNumber ? -1 : 1;
      }
      if (a.transactionIndex !== b.transactionIndex) {
        return a.transactionIndex - b.transactionIndex;
      }
      return a.logIndex - b.logIndex;
    });
  }

  private asNullableString(value: unknown): string | null {
    if (value === null || value === undefined) {
      return null;
    }
    const converted = String(value).trim();
    return converted ? converted : null;
  }
}
