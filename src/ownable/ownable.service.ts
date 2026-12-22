import { indexerLogBlockRange } from '../indexer/log-block-range';
import { NftService } from '@ownables/adapter-viem';
import { createPublicClient, http, parseAbiItem, getAddress } from 'viem';
import { nftInfo as readNftInfo, parseNftContractActions, validateNft } from '@ownables/core';
import { Injectable, MessageEvent, StreamableFile } from '@nestjs/common';
import {
  type AnchorValidationResult,
  type IndexedAnchorRecord,
  type IndexedPublicEvent,
  type ReplayIgnoredPublicEvent,
  type StateStore,
  type TypedPackage,
  type AnchorProvider,
  ConsumptionEvidencePendingError,
  OwnableService as CoreOwnableService,
} from '@ownables/core';
import {
  calculateOwnablePackageCid,
  collectOwnableAttachments,
  OWNABLE_ATTACHMENT_PREFIX,
  serializeOwnableChain,
  splitOwnableArchiveEntries,
} from '@ownables/core/utils';
import { NodePackageAssetIO } from '@ownables/platform-node';
import { ConfigService, type HubNetworkContext } from '../common/config/config.service';
import { CapacityError, ConflictError, NotFoundError, UserError } from '../interfaces/error';
import { NFTInfo } from '../interfaces/OwnableInfo';
import JSZip from 'jszip';
import { EventChain } from 'eqty-core';
import { ethers } from 'ethers';
import { Readable } from 'stream';
import { createHash } from 'node:crypto';
import { ArchiveStorageService } from '../storage/archive-storage.service';
import {
  HubStateRepository,
  IndexedAnchorEvent,
  IndexedPublicEventRow,
  type IndexedEventIdentity,
} from '../persistence/repos/hub-state.repository';
import {
  OwnableTransportService,
  type LiveIndexedPublicEvent,
  type AvailableOwnableDiscoveryEntry,
  type PublicEventStreamMessage,
} from './ownable-transport.service';
import { Observable } from 'rxjs';
import { filter, map } from 'rxjs/operators';
import { OwnableReplayService } from './ownable-replay.service';
import { QuarantineService } from '../quarantine/quarantine.service';
import type { QuarantinedOwnableUpload } from '../persistence/repos/hub-state.repository';

interface SignerIdentity {
  address?: string;
}

interface ReplayDerivedState {
  anchorVerification: AnchorValidationResult;
  freshness: {
    stale: boolean;
    missingReplayKeys: string[];
    latestReplayKey?: string;
  };
  ignoredPublicEvents: ReplayIgnoredPublicEvent[];
  nftInfo: NFTInfo | null;
  ownerNetwork: string;
  ownerAccount: string | null;
  owner: string | null;
  nftDeploymentBlock?: string;
  latestAppliedPublicEventId: string | null;
  missingConsumptionAnchors?: boolean;
  unprovenHistoricalConsumption?: boolean;
  referencedAttachments: Map<string, Uint8Array>;
}

interface OwnableVerificationResponse {
  ownableId: string;
  packageCid: string;
  verified: boolean;
  owner: string | null;
  ownerAccount: string | null;
  freshness: {
    stale: boolean;
    missingReplayKeys: string[];
    latestReplayKey?: string;
  };
  anchorVerification: AnchorValidationResult;
  ignoredPublicEvents: Array<{
    replayKey: string;
    transactionHash: string;
    logIndex: number;
    reason: string;
  }>;
  nft?: NFTInfo;
}

interface AvailableOwnablePackageMetadata {
  title: string;
  description?: string;
  thumbnailUrl?: string | null;
}

interface AvailableOwnableEntry {
  id: string;
  title: string;
  description?: string;
  issuer?: string;
  availableAt: string;
  package: {
    cid: string;
    thumbnailUrl?: string | null;
  };
}

interface OwnablePublicEventsResponse {
  ownableId: string;
  publicEvents: IndexedPublicEvent[];
}

interface PreparedUpload {
  ownableId: string;
  subjectId: string;
  cid: string;
  uploadDigest: string;
  eventChainDigest: string;
  eventChainBuffer: Buffer;
  packageFiles: Map<string, Uint8Array>;
  attachments: Map<string, Uint8Array>;
  previousOwnerAddress: string;
  ownerNetwork: string;
  expandedBytes: number;
}

interface AvailableUploadResult {
  status: 'available';
  created: boolean;
  ownableId: string;
  cid: string;
  owner?: string;
  ownerAccount?: string | null;
}

interface PendingUploadResult {
  status: 'pending';
  ownableId: string;
  expiresAt: string;
}

const CANONICAL_CHAIN_FILENAME = 'chain.json';
const LEGACY_CHAIN_FILENAME = 'eventChain.json';
const OWNABLE_RUNTIME_FILENAME = 'ownable_bg.wasm';
const EVM_ADDRESS_REGEX = /^0x[a-f0-9]{40}$/i;
const CAIP10_ACCOUNT_REGEX = /^([a-zA-Z0-9-]+):([a-zA-Z0-9-]+):([^:\s]+)$/;
const REQUIRED_OWNABLE_RUNTIME_EXPORTS = [
  'memory',
  'ownable_alloc',
  'ownable_free',
  'ownable_instantiate',
  'ownable_execute',
  'ownable_query',
  'ownable_register',
  'ownable_ingest',
  'ownable_encode_public_event',
] as const;
const REQUIRED_OWNABLE_RUNTIME_EXPORT_KINDS: Record<
  (typeof REQUIRED_OWNABLE_RUNTIME_EXPORTS)[number],
  WebAssembly.ImportExportKind
> = {
  memory: 'memory',
  ownable_alloc: 'function',
  ownable_free: 'function',
  ownable_instantiate: 'function',
  ownable_execute: 'function',
  ownable_query: 'function',
  ownable_register: 'function',
  ownable_ingest: 'function',
  ownable_encode_public_event: 'function',
};

function expandedSize(files: ReadonlyMap<string, Uint8Array>): number {
  return Array.from(files.values()).reduce((size, file) => size + file.byteLength, 0);
}

async function createZip(entries: Iterable<[string, Uint8Array]>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [filename, bytes] of entries) zip.file(filename, bytes);
  return zip.generateAsync({ type: 'nodebuffer' });
}

function attachmentEntries(attachments: ReadonlyMap<string, Uint8Array>): Array<[string, Uint8Array]> {
  return Array.from(attachments, ([cid, bytes]) => [`${OWNABLE_ATTACHMENT_PREFIX}${cid}`, bytes]);
}

function calculatePackageCid(files: ReadonlyMap<string, Uint8Array>): Promise<string> {
  return calculateOwnablePackageCid(Array.from(files, ([path, content]) => ({ path, content })));
}

function invalidBundle(error: unknown): never {
  if (error instanceof UserError || error instanceof CapacityError || error instanceof ConsumptionEvidencePendingError) {
    throw error;
  }
  throw new UserError(error instanceof Error ? error.message : 'Invalid Ownable bundle');
}

function requireStoredEvidence(error: unknown): never {
  if (error instanceof ConsumptionEvidencePendingError) {
    throw new UserError('UNVERIFIED_OWNABLE missing consumption replay evidence');
  }
  throw error;
}

function partitionArchive(files: ReadonlyMap<string, Uint8Array>) {
  try {
    return splitOwnableArchiveEntries(files);
  } catch (error) {
    invalidBundle(error);
  }
}

function serializeChainBuffer(buffer: Buffer): Buffer {
  const chain = EventChain.from(JSON.parse(buffer.toString('utf8')));
  return Buffer.from(JSON.stringify(serializeOwnableChain(chain)));
}

function normalizeEvmAddress(address: string, errorMessage = 'Invalid EVM address'): string {
  const normalized = address.trim().toLowerCase();
  if (!EVM_ADDRESS_REGEX.test(normalized)) {
    throw new Error(errorMessage);
  }
  return normalized;
}

function normalizeCaip10Account(account: string): string {
  const trimmed = account.trim();
  const match = CAIP10_ACCOUNT_REGEX.exec(trimmed);
  if (!match) {
    throw new Error('Invalid CAIP-10 account');
  }

  const namespaceRaw = match[1];
  const referenceRaw = match[2];
  const addressRaw = match[3];
  if (!namespaceRaw || !referenceRaw || !addressRaw) {
    throw new Error('Invalid CAIP-10 account');
  }

  const namespace = namespaceRaw.toLowerCase();
  const reference = referenceRaw.toLowerCase();
  const address = namespace === 'eip155' ? normalizeEvmAddress(addressRaw, 'Invalid CAIP-10 account') : addressRaw;

  return `${namespace}:${reference}:${address}`;
}

class InMemoryStateStore implements StateStore {
  private readonly stores = new Map<string, Map<any, any>>();

  async get(store: string, key: string): Promise<any> {
    return this.stores.get(store)?.get(key);
  }

  async getAll(store: string): Promise<Array<any>> {
    return Array.from(this.stores.get(store)?.values() ?? []);
  }

  async getMap(store: string): Promise<Map<any, any>> {
    return new Map(this.stores.get(store) ?? []);
  }

  async keys(store: string): Promise<string[]> {
    return Array.from(this.stores.get(store)?.keys() ?? []);
  }

  async set(store: string, key: string, value: any): Promise<void> {
    if (!this.stores.has(store)) this.stores.set(store, new Map());
    this.stores.get(store)?.set(key, value);
  }

  async setAll(store: string, map: Record<string, any> | Map<any, any>): Promise<void>;
  async setAll(data: Record<string, Record<string, any> | Map<any, any>>): Promise<void>;
  async setAll(
    storeOrData: string | Record<string, Record<string, any> | Map<any, any>>,
    mapMaybe?: Record<string, any> | Map<any, any>,
  ): Promise<void> {
    if (typeof storeOrData === 'string') {
      const store = storeOrData;
      const mapOrObj = mapMaybe;
      if (!mapOrObj) return;
      if (!this.stores.has(store)) this.stores.set(store, new Map());
      const storeMap = this.stores.get(store) as Map<any, any>;
      if (mapOrObj instanceof Map) {
        for (const [k, v] of mapOrObj.entries()) storeMap.set(k, v);
      } else {
        for (const [k, v] of Object.entries(mapOrObj)) storeMap.set(k, v);
      }
      return;
    }

    for (const [store, mapOrObj] of Object.entries(storeOrData)) {
      if (!this.stores.has(store)) this.stores.set(store, new Map());
      const storeMap = this.stores.get(store) as Map<any, any>;
      if (mapOrObj instanceof Map) {
        for (const [k, v] of mapOrObj.entries()) storeMap.set(k, v);
      } else {
        for (const [k, v] of Object.entries(mapOrObj)) storeMap.set(k, v);
      }
    }
  }

  async hasStore(store: string): Promise<boolean> {
    return this.stores.has(store);
  }

  async createStore(...stores: string[]): Promise<void> {
    for (const store of stores) if (!this.stores.has(store)) this.stores.set(store, new Map());
  }

  async deleteStore(store: string | RegExp): Promise<void> {
    if (typeof store === 'string') {
      this.stores.delete(store);
      return;
    }
    for (const name of this.stores.keys()) {
      if (store.test(name)) this.stores.delete(name);
    }
  }

  async listStores(): Promise<string[]> {
    return Array.from(this.stores.keys());
  }

  async delete(store: string, key: string): Promise<void> {
    this.stores.get(store)?.delete(key);
  }
}

@Injectable()
export class OwnableService {
  constructor(
    private config: ConfigService,
    private readonly storage: ArchiveStorageService,
    private readonly hubState: HubStateRepository,
    private readonly ownableTransport: OwnableTransportService,
    private readonly replay: OwnableReplayService,
    private readonly quarantine: QuarantineService,
  ) {}

  private readonly nftReaders = new Map<string, NftService>();
  private nftReader(network: HubNetworkContext): NftService {
    if (!network.anchorContractAddress) throw new UserError('NFT profile requires the network Anchor');
    const key = `${network.caip2}:${network.rpcUrl}:${network.anchorContractAddress}`;
    let reader = this.nftReaders.get(key);
    if (!reader) {
      reader = new NftService(createPublicClient({ transport: http(network.rpcUrl) }) as unknown as import("viem").PublicClient, undefined, network.anchorContractAddress);
      this.nftReaders.set(key, reader);
    }
    return reader;
  }

  async indexNftTransfers(network: HubNetworkContext, head: bigint): Promise<void> {
    const records = await this.hubState.listIndexedNfts(network.caip2);
    if (!records.length) return;
    const client = createPublicClient({ transport: http(network.rpcUrl) });
    const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)');
    const maxBlockSpan = indexerLogBlockRange() - 1n;
    for (const record of records) {
      const from = BigInt(record.observedBlock ?? record.deploymentBlock) + (record.observedBlock === null ? 0n : 1n);
      if (from > head) continue;
      const nft = validateNft({ network: network.caip2, address: record.address, id: record.tokenId }, record.ownableId);
      // Backfill multiple bounded queries so an older deployment can catch up in one run.
      const end = from + (maxBlockSpan + 1n) * 20n - 1n;
      const to = end < head ? end : head;
      let sawTransfer = false;
      for (let cursor = from; cursor <= to; cursor += maxBlockSpan + 1n) {
        const windowEnd = cursor + maxBlockSpan < to ? cursor + maxBlockSpan : to;
        const logs = await client.getLogs({
          address: getAddress(nft.address), event: transfer, args: { tokenId: BigInt(nft.id) },
          fromBlock: cursor, toBlock: windowEnd, strict: true,
        });
        if (logs.length) sawTransfer = true;
      }
      if (!sawTransfer && record.observedBlock !== null) {
        await this.hubState.advanceNftCursor(record.recordId, to);
        continue;
      }
      const observation = await this.nftReader(network).ownershipAt(nft, to);
      const holder = observation.status === 'minted' ? observation.holder : null;
      const account = holder ? this.ownerAccountForAddress(holder, network) : null;
      const metadata = holder ? await this.readAvailableOwnablePackageMetadata(record.packageCid) : undefined;
      const entry = metadata && {
        id: record.ownableId, title: metadata.title, description: metadata.description, issuer: record.issuer,
        availableAt: new Date().toISOString(), package: { cid: record.packageCid, thumbnailUrl: metadata.thumbnailUrl ?? null },
      };
      await this.hubState.recordNftOwnership(record.recordId, to, holder, account, entry);
    }
  }

  async getOwnableForNft(network: HubNetworkContext, address: string, tokenId: string) {
    let nft: NFTInfo;
    try { nft = validateNft({ network: network.caip2, address, id: tokenId }); }
    catch (error) { return invalidBundle(error); }
    const record = await this.hubState.getOwnableByNft(nft.network, nft.address, nft.id);
    if (!record?.ownableId || this.publicEventSubjectId(record.ownableId) !== ethers.toBeHex(BigInt(nft.id), 32)) {
      throw new NotFoundError('NFT has no published Ownable');
    }
    const verification = await this.getOwnableVerification(record.ownableId, network);
    if (!verification.verified || verification.nft?.id !== nft.id || verification.nft.address !== nft.address) {
      throw new NotFoundError('NFT has no verified Ownable');
    }
    const path = `/${network.slug}/ownables/${encodeURIComponent(record.ownableId)}`;
    return { ...verification, bundle: `${path}/bundle`, verification: `${path}/verification` };
  }

  private validateEventChain(chain: EventChain): void {
    if (!chain.events.length) throw new UserError('Empty event chain');
    if (chain.events.some((event) => !event.signature || !event.signerAddress)) {
      throw new UserError('Invalid event chain');
    }
  }

  private parseNftInfoFromChain(chain: EventChain): NFTInfo {
    const parsed = chain.events[0]?.parsedData;
    if (!parsed?.nft?.network || !parsed?.nft?.address || parsed?.nft?.id === undefined) {
      throw new UserError('Invalid event chain: missing NFT metadata in first event');
    }
    return { network: parsed.nft.network, address: parsed.nft.address, id: String(parsed.nft.id) };
  }

  private parseNftInfoFromOwnableInfo(info: unknown): NFTInfo | null {
    const nft = (info as { nft?: { network?: string; address?: string; id?: string | number } } | null)?.nft;
    if (!nft?.network || !nft.address || nft.id === undefined) {
      return null;
    }
    return {
      network: nft.network,
      address: nft.address,
      id: String(nft.id),
    };
  }

  private parseNftInfoFromRecord(
    record: {
      nftNetwork: string | null;
      nftContractAddress: string | null;
      nftTokenId: string | null;
    } | null,
  ): NFTInfo | null {
    if (!record?.nftNetwork || !record.nftContractAddress || record.nftTokenId === null) {
      return null;
    }
    return {
      network: record.nftNetwork,
      address: record.nftContractAddress,
      id: record.nftTokenId,
    };
  }

  private publicEventSubjectId(ownableId: string): string {
    return ethers.keccak256(ethers.getBytes(ownableId)).toLowerCase();
  }

  private async getOwnableRecordByOwnableId(ownableId: string) {
    return await this.hubState.getOwnableBySubjectId(this.publicEventSubjectId(ownableId));
  }

  private async readStoredOwnableId(recordId: string, packageCid: string, chainStorageKey?: string | null): Promise<string> {
    const chainBuffer = await this.storage.getEventChain(recordId, packageCid, chainStorageKey);
    const chain = EventChain.from(JSON.parse(chainBuffer.toString('utf8')));
    this.validateEventChain(chain);
    return chain.id;
  }

  private async deriveNftInfo(chain: EventChain, replayInfo?: unknown): Promise<NFTInfo | null> {
    try {
      return this.parseNftInfoFromChain(chain);
    } catch (error) {
      if (
        !(error instanceof UserError) ||
        error.message !== 'Invalid event chain: missing NFT metadata in first event'
      ) {
        throw error;
      }
    }

    const replayNftInfo = this.parseNftInfoFromOwnableInfo(replayInfo);
    if (replayNftInfo) {
      return replayNftInfo;
    }

    const persistedNftInfo = this.parseNftInfoFromRecord(await this.getOwnableRecordByOwnableId(chain.id));
    if (persistedNftInfo) {
      return persistedNftInfo;
    }

    return null;
  }

  private deriveOwnerNetwork(chain: EventChain): string {
    const parsed = chain.events[0]?.parsedData as { network_id?: string | number } | undefined;
    const networkId = parsed?.network_id;
    if (typeof networkId === 'number' && Number.isSafeInteger(networkId) && networkId > 0) {
      return `eip155:${networkId}`;
    }

    const match = typeof networkId === 'string' ? /^(?:eip155:)?([1-9]\d*)$/.exec(networkId) : null;
    if (match?.[1]) {
      return `eip155:${match[1]}`;
    }

    throw new UserError('Invalid event chain: invalid network_id in first event');
  }

  private deriveOwnerAccount(ownerAddress: string, ownerNetwork: string): string | null {
    try {
      return normalizeCaip10Account(`${ownerNetwork}:${ownerAddress}`);
    } catch {
      return null;
    }
  }

  private ownerAccountForAddress(ownerAddress: string, network: HubNetworkContext): string {
    try {
      return normalizeCaip10Account(`${network.caip2}:${normalizeEvmAddress(ownerAddress, 'owner must be a valid EVM address')}`);
    } catch {
      throw new UserError('owner must be a valid EVM address');
    }
  }

  private assertChainMatchesNetwork(chain: EventChain, network: HubNetworkContext): string {
    const ownerNetwork = this.deriveOwnerNetwork(chain);
    if (ownerNetwork !== network.caip2) {
      throw new UserError(`Ownable network ${ownerNetwork} does not match route network ${network.slug}`);
    }
    return ownerNetwork;
  }

  private indexedIdentity(network: HubNetworkContext): IndexedEventIdentity {
    if (!network.anchorContractAddress) {
      throw new UserError(`Hub network ${network.slug} has no deployed Anchor contract`);
    }
    return {
      slotName: network.slotName,
      chainId: network.chainId,
      anchorContractAddress: network.anchorContractAddress,
    };
  }

  private async assertStoredOwnableNetwork(
    record: { id: string; packageCid: string; chainStorageKey?: string | null },
    network: HubNetworkContext,
  ): Promise<void> {
    let chainBuffer: Buffer;
    try {
      chainBuffer = await this.storage.getEventChain(record.id, record.packageCid, record.chainStorageKey);
    } catch (error) {
      if (this.isMissingStoredChain(error)) {
        throw new NotFoundError('Ownable is not available on this network');
      }
      throw error;
    }
    const chain = EventChain.from(JSON.parse(chainBuffer.toString('utf8')));
    this.validateEventChain(chain);
    if (this.deriveOwnerNetwork(chain) !== network.caip2) {
      throw new NotFoundError('Ownable is not available on this network');
    }
  }

  private isMissingStoredChain(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const storageError = error as Error & { code?: string; status?: number; statusCode?: number };
    return storageError.code === 'ENOENT'
      || storageError.code === 'NoSuchKey'
      || storageError.code === 'NotFound'
      || storageError.status === 404
      || storageError.statusCode === 404;
  }

  private deriveAvailableOwnableTitle(name: string): string {
    const trimmedName = name.trim();
    if (!trimmedName) {
      return '';
    }

    const normalizedName = trimmedName.replace(/^ownable-/, '').replace(/-ownable$/, '');
    const words = normalizedName
      .split(/[-_]+/)
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1));

    return words.join(' ') || trimmedName;
  }

  private normalizeOptionalText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }

    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }

  private normalizeThumbnailUrl(value: unknown): string | null | undefined {
    const candidate = this.normalizeOptionalText(value);
    if (!candidate) {
      return undefined;
    }

    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'data:') {
        return parsed.toString();
      }
    } catch {
      return undefined;
    }

    return undefined;
  }

  private async readAvailableOwnablePackageMetadata(cid: string): Promise<AvailableOwnablePackageMetadata> {
    const fallback = { title: cid, thumbnailUrl: null } satisfies AvailableOwnablePackageMetadata;

    try {
      const zipped = new JSZip();
      await zipped.loadAsync(await this.storage.getPackageZip(cid), { createFolders: true });
      const packageJsonFile = zipped.file('package.json');
      if (!packageJsonFile) {
        return fallback;
      }

      const packageJson = JSON.parse(await packageJsonFile.async('string')) as {
        title?: unknown;
        name?: unknown;
        description?: unknown;
        thumbnailUrl?: unknown;
        image?: unknown;
      };
      const explicitTitle = this.normalizeOptionalText(packageJson.title);
      const packageName = this.normalizeOptionalText(packageJson.name);
      const title = explicitTitle ?? (packageName ? this.deriveAvailableOwnableTitle(packageName) : fallback.title);

      return {
        title,
        description: this.normalizeOptionalText(packageJson.description),
        thumbnailUrl: this.normalizeThumbnailUrl(packageJson.thumbnailUrl ?? packageJson.image) ?? null,
      };
    } catch {
      return fallback;
    }
  }

  private toIndexedPublicEvent(row: IndexedPublicEventRow): IndexedPublicEvent | null {
    if (!row.sourceAddress || !row.eventType || !row.dataHex) {
      return null;
    }

    return {
      source: row.sourceAddress,
      eventType: row.eventType,
      data: row.dataHex,
      blockNumber: Number(row.blockNumber),
      transactionHash: row.transactionHash,
      transactionIndex: row.transactionIndex,
      logIndex: row.logIndex,
      timestamp: row.eventTimestamp ? Number(row.eventTimestamp) : undefined,
    };
  }

  private toIndexedAnchorRecord(row: IndexedAnchorEvent, expectedOwner?: string): IndexedAnchorRecord | null {
    const ownerAddress = row.ownerAddress?.toLowerCase();
    if (expectedOwner && ownerAddress && ownerAddress !== expectedOwner.toLowerCase()) {
      return null;
    }

    const payload =
      row.payloadJson && typeof row.payloadJson === 'object' && !Array.isArray(row.payloadJson)
        ? (row.payloadJson as Record<string, unknown>)
        : null;
    const key = typeof payload?.key === 'string' ? payload.key.trim().toLowerCase() : '';
    const value = typeof payload?.value === 'string' ? payload.value.trim().toLowerCase() : '';
    if (!key || !value) {
      return null;
    }

    return {
      key,
      value,
      transactionHash: row.transactionHash,
      blockNumber: Number(row.blockNumber),
      transactionIndex: row.transactionIndex,
      logIndex: row.logIndex,
    };
  }

  private buildAnchorVerificationResult(
    anchorEvents: IndexedAnchorEvent[],
    anchors: Array<{ key: { hex: string }; value: { hex: string } }>,
    expectedOwner?: string,
  ): AnchorValidationResult {
    return this.replay.validateAnchors(anchors, this.buildIndexedAnchorRecords(anchorEvents, expectedOwner));
  }

  private buildIndexedAnchorRecords(anchorEvents: IndexedAnchorEvent[], expectedOwner?: string): IndexedAnchorRecord[] {
    return anchorEvents
      .map((row) => this.toIndexedAnchorRecord(row, expectedOwner))
      .filter((record): record is IndexedAnchorRecord => Boolean(record));
  }

  private async verifyConsumptionAnchors(
    chain: EventChain,
    network: HubNetworkContext,
  ): Promise<AnchorValidationResult> {
    this.assertChainMatchesNetwork(chain, network);
    const identity = this.indexedIdentity(network);
    const expected = chain.anchorMap;
    const signers = new Map(expected.map(({ key, signer }) => [key.hex.toLowerCase(), signer.toLowerCase()]));
    const rows = await this.hubState.listIndexedAnchorEventsByAnchorKeys(
      expected.map(({ key }) => key.hex),
      identity,
    );
    const records: IndexedAnchorRecord[] = [];
    for (const row of rows) {
      if (
        row.slotName !== identity.slotName ||
        row.chainId !== identity.chainId ||
        row.anchorContractAddress.toLowerCase() !== identity.anchorContractAddress
      ) continue;
      const record = this.toIndexedAnchorRecord(row);
      if (record && signers.get(record.key) === row.ownerAddress?.toLowerCase()) records.push(record);
    }
    return this.replay.validateAnchors(expected, records);
  }

  private sanitizeIgnoredPublicEvents(ignoredPublicEvents: ReplayIgnoredPublicEvent[]) {
    return ignoredPublicEvents.map(({ replayKey, event, reason }) => ({
      replayKey,
      transactionHash: event.transactionHash,
      logIndex: event.logIndex,
      reason,
    }));
  }

  private assertReplayVerification(result: ReplayDerivedState): void {
    if (result.missingConsumptionAnchors) {
      throw new UserError('UNVERIFIED_OWNABLE missing consumption anchor evidence');
    }
    if (!result.anchorVerification.verified) {
      const missingAnchorKeys = Object.entries(result.anchorVerification.anchors)
        .filter(([, transactionHash]) => !transactionHash)
        .map(([key]) => key);
      throw new UserError(`UNVERIFIED_OWNABLE missingAnchorKeys=${missingAnchorKeys.join(',')}`);
    }

    if (result.freshness.stale) {
      throw new UserError(`STALE_OWNABLE missingReplayKeys=${result.freshness.missingReplayKeys.join(',')}`);
    }
  }

  private unsupportedRuntimeError(reason: string): UserError {
    return new UserError(
      `Invalid package: unsupported Ownable runtime in '${OWNABLE_RUNTIME_FILENAME}'. Expected raw-ABI exports with no wasm imports; ${reason}`,
    );
  }

  private assertSupportedOwnableRuntime(files: ReadonlyMap<string, Uint8Array>): void {
    const wasm = files.get(OWNABLE_RUNTIME_FILENAME);
    if (!wasm) {
      throw new UserError(`Invalid package: '${OWNABLE_RUNTIME_FILENAME}' is missing`);
    }

    let runtimeModule: WebAssembly.Module;
    try {
      runtimeModule = new WebAssembly.Module(Uint8Array.from(wasm));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw this.unsupportedRuntimeError(`the wasm binary could not be compiled (${detail})`);
    }

    const imports = WebAssembly.Module.imports(runtimeModule);
    if (imports.length > 0) {
      const modules = Array.from(new Set(imports.map(({ module }) => module))).join(', ');
      throw this.unsupportedRuntimeError(`found unsupported imports from module(s): ${modules}`);
    }

    const runtimeExports = WebAssembly.Module.exports(runtimeModule);
    const exportKinds = new Map(runtimeExports.map(({ name, kind }) => [name, kind]));
    const missingExports = REQUIRED_OWNABLE_RUNTIME_EXPORTS.filter((name) => !exportKinds.has(name));
    if (missingExports.length > 0) {
      throw this.unsupportedRuntimeError(`missing required raw-ABI exports: ${missingExports.join(', ')}`);
    }

    const wrongKindExports = REQUIRED_OWNABLE_RUNTIME_EXPORTS.flatMap((name) => {
      const actualKind = exportKinds.get(name);
      const expectedKind = REQUIRED_OWNABLE_RUNTIME_EXPORT_KINDS[name];
      if (actualKind === expectedKind) return [];
      return [`${name} (expected ${expectedKind}, found ${actualKind ?? 'missing'})`];
    });
    if (wrongKindExports.length > 0) {
      throw this.unsupportedRuntimeError(`wrong raw-ABI export kinds: ${wrongKindExports.join(', ')}`);
    }
  }

  private async replayOwnable(
    packageCid: string,
    eventChainBuffer: Buffer,
    files: ReadonlyMap<string, Uint8Array>,
    attachments: ReadonlyMap<string, Uint8Array>,
    network: HubNetworkContext,
    allowHistoricalConsumption = false,
  ): Promise<ReplayDerivedState> {
    const chain = EventChain.from(JSON.parse(eventChainBuffer.toString('utf8')));
    this.validateEventChain(chain);
    const ownerNetwork = this.assertChainMatchesNetwork(chain, network);
    const identity = this.indexedIdentity(network);
    const declaration = files.get('contract-actions.json');
    const genesis = chain.events[0].parsedData;
    const automaticNft = genesis.nft?.network && genesis.nft.address && genesis.nft.id === undefined;
    if (!!declaration !== !!automaticNft) throw new UserError('NFT profile and signed binding must be provided together');
    if (declaration) {
      try { parseNftContractActions(JSON.parse(Buffer.from(declaration).toString('utf8'))); }
      catch (error) { invalidBundle(error); }
      if (chain.events.length !== 1 || genesis.package !== packageCid || await calculatePackageCid(files) !== packageCid) {
        throw new UserError('NFT publication must contain its signed genesis and package');
      }
    }
    const hasConsumptionClaims = CoreOwnableService.hasConsumptionClaims(chain);
    const historicalConsumption = hasConsumptionClaims && !CoreOwnableService.hasBoundConsumptionClaims(chain);
    if (historicalConsumption && !allowHistoricalConsumption) {
      throw new UserError('Historical consume event has no verification proof');
    }
    const verifyConsumption = hasConsumptionClaims && !historicalConsumption;
    if (verifyConsumption && (chain.events[0].parsedData.package !== packageCid || await calculatePackageCid(files) !== packageCid)) {
      throw new UserError('Ownable runtime package does not match its signed CID');
    }
    // The shared verifier charges each referenced attachment again as it reads it.
    const snapshotBudget = this.expandedLimit() - expandedSize(files) - eventChainBuffer.byteLength;
    const referencedAttachments = await collectOwnableAttachments(
      chain,
      async (cid) => attachments.get(cid),
      { maxExpandedBytes: snapshotBudget },
    ).catch(invalidBundle);

    const anchorPairs = chain.anchorMap.map(({ key, value }) => ({ key, value }));
    const indexedAnchorEvents = verifyConsumption
      ? []
      : await this.hubState.listIndexedAnchorEventsByAnchorKeys(
          anchorPairs.map(({ key }) => key.hex),
          identity,
        );
    const indexedAnchorRecords = this.buildIndexedAnchorRecords(
      indexedAnchorEvents,
      chain.events.at(-1)?.signerAddress?.toLowerCase(),
    );
    // The indexer commits anchors and public events together. Read anchors first
    // so the public-event query includes the full window through each checkpoint.
    const consumptionAnchors = verifyConsumption ? await this.verifyConsumptionAnchors(chain, network) : undefined;
    const indexedPublicRows = await this.hubState.listIndexedPublicEventsBySubjectId(
      this.publicEventSubjectId(chain.id),
      identity,
    );

    const stateStore = new InMemoryStateStore();
    const anchorProvider: AnchorProvider = {
      address: '0x0000000000000000000000000000000000000000',
      chainId: 0,
      signer: null,
      sign: async () => {},
      anchor: async () => {},
      submitAnchors: async () => undefined,
      emitPublicEvent: async () => {
        throw new Error('emitPublicEvent is not supported in hub replay');
      },
      verifyAnchors: async (...anchors: Array<{ key: { hex: string }; value: { hex: string } }>) =>
        this.buildAnchorVerificationResult(
          indexedAnchorEvents,
          anchors,
          chain.events.at(-1)?.signerAddress?.toLowerCase(),
        ),
    };

    const packageInfo: TypedPackage = {
      title: packageCid,
      name: packageCid,
      cid: packageCid,
      isDynamic: true,
      hasMetadata: false,
      hasWidgetState: false,
      hasAttachments: false,
      isClosable: false,
      isConsumable: false,
      isConsumer: false,
      isTransferable: false,
      versions: [{ date: new Date(), cid: packageCid }],
    };

    const packageAssetIO = new NodePackageAssetIO({
      infoResolver: () => packageInfo,
      assetLoader: async (_packageCid, name) => files.get(name),
      assetList: async () => Array.from(files.keys()),
    });

    const { eventChains, ownables: coreOwnables } = this.replay.createRuntime(
      stateStore,
      anchorProvider,
      packageAssetIO,
    );
    try {
      const anchorVerification = consumptionAnchors
        ?? await eventChains.verify(chain as any, { indexedRecords: indexedAnchorRecords });
      await coreOwnables.initWorker(chain.id, packageCid);
      const indexedEventsWithRowId = indexedPublicRows
        .map((row) => ({ rowId: row.id, event: this.toIndexedPublicEvent(row) }))
        .filter((value): value is { rowId: string; event: IndexedPublicEvent } => Boolean(value.event));
      const indexedEvents = indexedEventsWithRowId.map(({ event }) => event);
      const consumption = verifyConsumption
        ? await coreOwnables.replayConsumptionChain(chain, {
            getAttachment: async (cid) => referencedAttachments.get(cid),
            verifySignature: async (address, domain, types, value, signature) =>
              ethers.verifyTypedData(domain, types, value, signature).toLowerCase() === address.toLowerCase(),
            verifyAnchors: async (proofChain) =>
              proofChain === chain ? anchorVerification : this.verifyConsumptionAnchors(proofChain, network),
            getPublicEvents: async (proofChain) =>
              proofChain === chain ? indexedEvents : this.listIndexedPublicEventsForOwnable(proofChain.id, network),
            maxSnapshotBytes: snapshotBudget,
          }, files.get(OWNABLE_RUNTIME_FILENAME)).catch(invalidBundle)
        : undefined;
      const privateStateDump = consumption?.stateDump ?? await coreOwnables.apply(chain as any, []);
      const consumedReplayKeys = new Set(consumption?.appliedPublicReplayKeys);
      const replayKey = (event: IndexedPublicEvent) => `${event.transactionHash.toLowerCase()}:${event.logIndex}`;
      const pendingEvents = indexedEvents.filter((event) => !consumedReplayKeys.has(replayKey(event)));
      const replay = await coreOwnables.attemptReplayIndexedPublicEvents(chain.id, privateStateDump, pendingEvents);

      const appliedReplayKeys = new Set([...consumedReplayKeys, ...replay.appliedReplayKeys]);
      const ignoredReplayKeys = new Set(replay.ignoredPublicEvents.map(({ replayKey }) => replayKey));
      const freshness = this.replay.freshness(indexedEvents, appliedReplayKeys, ignoredReplayKeys);

      const info = await coreOwnables.rpc(chain.id).query({ get_info: {} }, replay.stateDump);
      let owner: string | null = String(info.owner ?? '').toLowerCase();
      let nftInfo: NFTInfo | null;
      let nftDeploymentBlock: string | undefined;
      if (automaticNft) {
        try {
          nftInfo = readNftInfo(info, chain.id);
          const issuer = chain.events[0].signerAddress;
          if (info.issuer?.toLowerCase() !== issuer?.toLowerCase() || nftInfo.network !== network.caip2
            || genesis.nft.network !== nftInfo.network || genesis.nft.address.toLowerCase() !== nftInfo.address) {
            throw new Error('NFT metadata differs from signed genesis');
          }
          const reader = this.nftReader(network);
          await reader.verifyGenesis(chain);
          nftDeploymentBlock = (await reader.verifyCollection(nftInfo, issuer)).deploymentBlock;
          const ownership = await reader.ownership(nftInfo);
          owner = ownership.status === 'minted' ? ownership.holder.toLowerCase() : null;
        } catch (error) { return invalidBundle(error); }
      } else {
        if (!owner) throw new UserError('Unable to derive owner from replayed state');
        nftInfo = await this.deriveNftInfo(chain, info);
      }

      const latestAppliedPublicEventId = indexedEventsWithRowId
        .filter(({ event }) => appliedReplayKeys.has(replayKey(event))).at(-1)?.rowId ?? null;


      return {
        anchorVerification,
        freshness,
        ignoredPublicEvents: replay.ignoredPublicEvents,
        nftInfo,
        ownerNetwork,
        ownerAccount: owner ? this.deriveOwnerAccount(owner, ownerNetwork) : null,
        nftDeploymentBlock,
        owner,
        latestAppliedPublicEventId: latestAppliedPublicEventId ?? null,
        ...(consumption && !consumption.verified ? { missingConsumptionAnchors: true } : {}),
        ...(historicalConsumption ? { unprovenHistoricalConsumption: true } : {}),
        referencedAttachments,
      };
    } finally {
      coreOwnables.clearRpc(chain.id);
    }
  }

  private async replayStoredOwnable(
    ownableId: string,
    packageCid: string,
    network: HubNetworkContext,
    chainStorageKey?: string | null,
  ): Promise<ReplayDerivedState> {
    const { eventChainBuffer, files, attachments } = await this.readStoredArchive(ownableId, packageCid, chainStorageKey);
    return this.replayOwnable(packageCid, eventChainBuffer, files, attachments, network, true).catch(requireStoredEvidence);
  }

  private async readStoredArchive(ownableId: string, packageCid: string, chainStorageKey?: string | null) {
    const eventChainBuffer = await this.storage.getEventChain(ownableId, packageCid, chainStorageKey);
    const remainingBytes = this.expandedLimit() - eventChainBuffer.byteLength;
    const { assets: files } = partitionArchive(await this.unzip(await this.storage.getPackageZip(packageCid), remainingBytes));
    const sidecar = chainStorageKey ? await this.storage.getEventChainAttachments(chainStorageKey) : undefined;
    const attachments = sidecar
      ? partitionArchive(await this.unzip(sidecar, remainingBytes - expandedSize(files))).attachments
      : new Map<string, Uint8Array>();
    this.assertSupportedOwnableRuntime(files);
    return { eventChainBuffer, files, attachments };
  }

  async existsOwnableChain(ownableId: string, packageCid: string, chainStorageKey?: string | null): Promise<boolean> {
    return await this.storage.hasEventChain(ownableId, packageCid, chainStorageKey);
  }

  async existsPkg(pkg: string): Promise<boolean> {
    return await this.storage.hasPackage(pkg);
  }

  private expandedLimit(): number {
    return this.config.getAppConfig().quarantine?.maxExpandedProcessingBytes ?? 536870912;
  }

  private async unzip(data: Uint8Array, maxExpandedBytes = this.expandedLimit()): Promise<Map<string, Buffer>> {
    const zip = new JSZip();
    const archive = await zip.loadAsync(data, { createFolders: true });
    const entries = new Map<string, Buffer>();
    let expandedBytes = 0;
    for (const [filename, file] of Object.entries(archive.files)) {
      if (file.dir) continue;
      if (file.unsafeOriginalName !== undefined && file.unsafeOriginalName !== filename) {
        throw new UserError(`Invalid Ownable archive path: ${file.unsafeOriginalName}`);
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of new Readable().wrap(file.nodeStream())) {
        expandedBytes += chunk.length;
        bytes += chunk.length;
        if (expandedBytes > maxExpandedBytes) {
          throw new CapacityError(503, 'QUARANTINE_CAPACITY_EXHAUSTED', 'Expanded upload processing capacity is exhausted');
        }
        chunks.push(chunk);
      }
      entries.set(filename, Buffer.concat(chunks, bytes));
    }
    return entries;
  }

  private resolveChainFile(files: Map<string, Buffer>): { buffer: Buffer; aliases: string[] } {
    const canonical = files.get(CANONICAL_CHAIN_FILENAME);
    const legacy = files.get(LEGACY_CHAIN_FILENAME);

    if (!canonical && !legacy) {
      throw new UserError(`Invalid package: '${CANONICAL_CHAIN_FILENAME}' or '${LEGACY_CHAIN_FILENAME}' is missing`);
    }

    if (canonical && legacy && !canonical.equals(legacy)) {
      throw new UserError(`Invalid package: '${CANONICAL_CHAIN_FILENAME}' and '${LEGACY_CHAIN_FILENAME}' differ`);
    }

    return {
      buffer: canonical ?? (legacy as Buffer),
      aliases: [CANONICAL_CHAIN_FILENAME, LEGACY_CHAIN_FILENAME].filter((filename) => files.has(filename)),
    };
  }

  async getOwnableVerification(ownableId: string, network: HubNetworkContext): Promise<OwnableVerificationResponse> {
    const record = await this.getOwnableRecordByOwnableId(ownableId);
    if (!record) throw new NotFoundError(`Ownable with id ${ownableId} not available on this hub`);
    await this.assertStoredOwnableNetwork(record, network);
    if (!(await this.existsOwnableChain(record.id, record.packageCid, record.chainStorageKey))) {
      throw new NotFoundError(`Ownable chain with id ${ownableId} not available on this hub`);
    }
    if (!(await this.existsPkg(record.packageCid))) {
      throw new NotFoundError(`Ownable package with id ${ownableId} not available on this hub`);
    }

    const replayState = await this.replayStoredOwnable(record.id, record.packageCid, network, record.chainStorageKey);

    return {
      ownableId,
      packageCid: record.packageCid,
      verified: replayState.anchorVerification.verified
        && !replayState.missingConsumptionAnchors
        && !replayState.unprovenHistoricalConsumption
        && !replayState.freshness.stale,
      owner: replayState.owner,
      ownerAccount: replayState.ownerAccount,
      freshness: replayState.freshness,
      anchorVerification: replayState.anchorVerification,
      ignoredPublicEvents: this.sanitizeIgnoredPublicEvents(replayState.ignoredPublicEvents),
      ...(replayState.nftInfo ? { nft: replayState.nftInfo } : {}),
    };
  }

  async getOwnablePublicEvents(ownableId: string, network: HubNetworkContext): Promise<OwnablePublicEventsResponse> {
    const record = await this.getOwnableRecordByOwnableId(ownableId);
    if (record) {
      await this.assertStoredOwnableNetwork(record, network);
    }
    return {
      ownableId,
      publicEvents: await this.listIndexedPublicEventsForOwnable(ownableId, network),
    };
  }

  async streamOwnablePublicEvents(
    ownableIdsInput: string[] | string | undefined,
    fromBlockInput: string | string[] | undefined,
    network: HubNetworkContext,
  ): Promise<Observable<MessageEvent>> {
    const ownableIds = this.normalizeOwnableIds(ownableIdsInput);
    const fromBlock = this.normalizeFromBlock(fromBlockInput);
    const subjectToOwnableId = new Map(
      ownableIds.map((ownableId) => [this.publicEventSubjectId(ownableId), ownableId]),
    );
    const watchedSubjectIds = Array.from(subjectToOwnableId.keys());
    const activeIdentity = this.indexedIdentity(network);

    return new Observable<MessageEvent>((subscriber) => {
      const seenEventKeys = new Set<string>();
      const bufferedLiveMessages: LiveIndexedPublicEvent[] = [];
      let replayReady = false;

      const emitLiveMessage = (message: LiveIndexedPublicEvent) => {
        const dedupeKey = this.publicEventStreamDedupKey(message.subjectId, message.publicEvent);
        if (seenEventKeys.has(dedupeKey)) {
          return;
        }
        seenEventKeys.add(dedupeKey);
        subscriber.next({
          type: 'public-event',
          data: {
            ownableId: subjectToOwnableId.get(message.subjectId) as string,
            publicEvent: message.publicEvent,
          } satisfies PublicEventStreamMessage,
        });
      };

      const liveSubscription = this.ownableTransport
        .watchPublicEvents()
        .pipe(
          filter(
            (message) =>
              subjectToOwnableId.has(message.subjectId) && this.matchesPublicEventIdentity(message, activeIdentity),
          ),
        )
        .subscribe({
          next: (message) => {
            if (!replayReady) {
              bufferedLiveMessages.push(message);
              return;
            }
            emitLiveMessage(message);
          },
          error: (error) => subscriber.error(error),
        });

      void (async () => {
        try {
          const replayRows = await this.hubState.listIndexedPublicEventsBySubjectIdsAfter(
            watchedSubjectIds,
            fromBlock,
            null,
            activeIdentity,
          );

          for (const row of replayRows) {
            const publicEvent = this.toIndexedPublicEvent(row);
            if (!publicEvent) {
              continue;
            }

            const ownableId = subjectToOwnableId.get(row.subjectId ?? '');
            if (!ownableId) {
              continue;
            }

            seenEventKeys.add(this.publicEventStreamDedupKey(row.subjectId, publicEvent));
            subscriber.next({
              type: 'public-event',
              data: {
                ownableId,
                publicEvent,
              } satisfies PublicEventStreamMessage,
            });
          }

          replayReady = true;
          for (const message of bufferedLiveMessages) {
            emitLiveMessage(message);
          }
        } catch (error) {
          subscriber.error(error);
        }
      })();

      return () => liveSubscription.unsubscribe();
    });
  }

  streamAvailableOwnables(ownerAddress: string, network: HubNetworkContext): Observable<MessageEvent> {
    const localDiscovery = this.config.isLocalDevRecipientDiscoveryEnabled();
    if (!localDiscovery && !this.config.isPublicTestnetNftDiscoveryEnabled(network)) {
      throw new UserError('RECIPIENT_DISCOVERY_DISABLED');
    }

    const owner = this.ownerAccountForAddress(ownerAddress, network);
    return this.ownableTransport.watchAvailableOwnables().pipe(
      filter((message) => message.owner === owner && (localDiscovery || message.verifiedNft === true)),
      map(
        (message): MessageEvent => ({
          type: 'available-ownable',
          data: { owner: message.owner, entry: message.entry },
        }),
      ),
    );
  }

  private async prepareUpload(buffer: Uint8Array, signer?: SignerIdentity, verbose = false): Promise<PreparedUpload> {
    if (buffer.byteLength > 268435456) {
      throw new CapacityError(413, 'UPLOAD_TOO_LARGE', 'Upload exceeds the 268435456 byte limit');
    }
    if (verbose) console.log('unzipping Zip files into memory');
    const files = await this.unzip(buffer);
    const { buffer: eventChainBuffer, aliases: chainAliases } = this.resolveChainFile(files);
    const eventChainJson = JSON.parse(eventChainBuffer.toString());
    const chain = EventChain.from(eventChainJson);
    this.validateEventChain(chain);
    const ownerNetwork = this.deriveOwnerNetwork(chain);
    const { assets: packageFiles, attachments } = partitionArchive(files);
    this.assertSupportedOwnableRuntime(packageFiles);

    const ownerFromPrivateState =
      chain.events.at(-1)?.signerAddress?.toLowerCase() ?? signer?.address?.toLowerCase() ?? '';

    if (verbose) console.log(`normalizing ${chainAliases.join(', ')} into ${CANONICAL_CHAIN_FILENAME}`);
    const cid = await calculatePackageCid(packageFiles);

    return {
      ownableId: chain.id,
      subjectId: this.publicEventSubjectId(chain.id),
      cid,
      uploadDigest: createHash('sha256').update(buffer).digest('hex'),
      eventChainDigest: createHash('sha256').update(eventChainBuffer).digest('hex'),
      eventChainBuffer,
      packageFiles,
      attachments,
      previousOwnerAddress: ownerFromPrivateState || '0x0000000000000000000000000000000000000000',
      ownerNetwork,
      expandedBytes: expandedSize(files),
    };
  }

  private networkForPreparedUpload(prepared: PreparedUpload): HubNetworkContext {
    if (prepared.ownerNetwork === 'eip155:8453') return this.config.resolveHubNetwork('base');
    if (prepared.ownerNetwork === 'eip155:84532') return this.config.resolveHubNetwork('base-sepolia');
    throw new UserError(`Unsupported Ownable network: ${prepared.ownerNetwork}`);
  }

  private hasOnlyMissingAnchorEvidence(replayState: ReplayDerivedState): boolean {
    if (replayState.missingConsumptionAnchors) return !replayState.freshness.stale;
    if (replayState.anchorVerification.verified) return false;
    const transactionHashes = Object.values(replayState.anchorVerification.anchors);
    return transactionHashes.length > 0 && transactionHashes.every((transactionHash) => !transactionHash);
  }

  private async isStrictSuccessor(record: { id: string; packageCid: string; chainStorageKey?: string | null }, chainBuffer: Buffer): Promise<boolean> {
    try {
      const current = EventChain.from(
        JSON.parse((await this.storage.getEventChain(record.id, record.packageCid, record.chainStorageKey)).toString('utf8')),
      );
      const candidate = EventChain.from(JSON.parse(chainBuffer.toString('utf8')));
      if (candidate.events.length <= current.events.length) return false;
      const candidateEvents = serializeOwnableChain(candidate).events;
      return serializeOwnableChain(current).events.every((event, index) =>
        JSON.stringify(event) === JSON.stringify(candidateEvents[index]),
      );
    } catch {
      return false;
    }
  }

  private async availableEntry(prepared: PreparedUpload, replayState: ReplayDerivedState): Promise<AvailableOwnableDiscoveryEntry> {
    const metadata = await this.readAvailableOwnablePackageMetadata(prepared.cid);
    return {
      id: prepared.ownableId,
      title: metadata.title,
      ...(metadata.description ? { description: metadata.description } : {}),
      ...(prepared.previousOwnerAddress ? { issuer: prepared.previousOwnerAddress } : {}),
      availableAt: new Date().toISOString(),
      package: { cid: prepared.cid, thumbnailUrl: metadata.thumbnailUrl ?? null },
    };
  }

  private async publishPreparedUpload(
    prepared: PreparedUpload,
    replayState: ReplayDerivedState,
    quarantineId: string,
  ): Promise<AvailableUploadResult> {
    await this.storage.storePackageArtifacts(prepared.cid, await createZip(prepared.packageFiles), prepared.packageFiles);
    const chainBytes = serializeChainBuffer(prepared.eventChainBuffer);
    const chainStorageKey = await this.storage.storeImmutableEventChain(
      prepared.ownableId,
      createHash('sha256').update(chainBytes).digest('hex'),
      chainBytes,
    );
    if (replayState.referencedAttachments.size > 0) {
      await this.storage.storeEventChainAttachments(chainStorageKey, await createZip(attachmentEntries(replayState.referencedAttachments)));
    }
    const entry = await this.availableEntry(prepared, replayState);
    await this.hubState.publishQuarantinedUpload({
      nftDeploymentBlock: replayState.nftDeploymentBlock,
      nftNetwork: replayState.nftInfo?.network,
      nftContractAddress: replayState.nftInfo?.address,
      nftTokenId: replayState.nftInfo?.id,
      quarantineId,
      ownableId: prepared.ownableId,
      packageCid: prepared.cid,
      uploadDigest: prepared.uploadDigest,
      previousOwnerAddress: prepared.previousOwnerAddress,
      subjectId: prepared.subjectId,
      chainStorageKey,
      owner: replayState.owner,
      ownerAccount: replayState.ownerAccount,
      latestAppliedPublicEventId: replayState.latestAppliedPublicEventId,
      notification: { owner: replayState.ownerAccount, entry, ...(replayState.nftDeploymentBlock ? { verifiedNft: true } : {}) },
    });
    return {
      status: 'available',
      created: true,
      ownableId: prepared.ownableId,
      cid: prepared.cid,
      owner: replayState.owner,
      ownerAccount: replayState.ownerAccount,
      ...(replayState.nftInfo
        ? {
            nftNetwork: replayState.nftInfo.network,
            smartContractAddress: replayState.nftInfo.address,
            NftId: replayState.nftInfo.id,
          }
        : {}),
    };
  }

  private async promoteQuarantinedUpload(upload: QuarantinedOwnableUpload): Promise<AvailableUploadResult | PendingUploadResult | null> {
    let release: () => Promise<void>;
    try {
      release = await this.quarantine.acquireProcessing();
    } catch (error) {
      if (!(error instanceof CapacityError)) throw error;
      await this.quarantine.defer(upload.id);
      return { status: 'pending', ownableId: upload.ownableId, expiresAt: upload.expiresAt };
    }
    try {
      let prepared: PreparedUpload;
      try {
        prepared = await this.prepareUpload(await this.quarantine.load(upload));
      } catch (error) {
        await this.quarantine.reject(upload.id, 'STAGED_UPLOAD_INVALID', error instanceof Error ? error.message : String(error));
        await this.quarantine.cleanupPrivateObject(upload);
        return null;
      }
      let network: HubNetworkContext;
      try {
        network = this.networkForPreparedUpload(prepared);
      } catch (error) {
        await this.quarantine.reject(upload.id, 'STAGED_UPLOAD_INVALID', error instanceof Error ? error.message : String(error));
        await this.quarantine.cleanupPrivateObject(upload);
        return null;
      }
      return await this.verifyAndPublishQuarantinedUpload(upload, prepared, network);
    } finally {
      await release();
    }
  }

  private async verifyAndPublishQuarantinedUpload(
    upload: QuarantinedOwnableUpload,
    prepared: PreparedUpload,
    network: HubNetworkContext,
  ): Promise<AvailableUploadResult | PendingUploadResult | null> {
    if (
      prepared.ownableId !== upload.ownableId ||
      prepared.uploadDigest !== upload.uploadDigest ||
      prepared.cid !== upload.packageCid ||
      prepared.subjectId !== upload.subjectId
    ) {
      await this.quarantine.reject(upload.id, 'STAGED_UPLOAD_IDENTITY_MISMATCH');
      await this.quarantine.cleanupPrivateObject(upload);
      return null;
    }
    try {
      const replayState = await this.replayOwnable(
        prepared.cid,
        prepared.eventChainBuffer,
        prepared.packageFiles,
        prepared.attachments,
        network,
      );
      if (this.hasOnlyMissingAnchorEvidence(replayState)) {
        await this.quarantine.defer(upload.id);
        return { status: 'pending', ownableId: upload.ownableId, expiresAt: upload.expiresAt };
      }
      this.assertReplayVerification(replayState);
      const result = await this.publishPreparedUpload(prepared, replayState, upload.id);
      await this.quarantine.cleanupPrivateObject(upload);
      return result;
    } catch (error) {
      if (error instanceof ConsumptionEvidencePendingError) {
        await this.quarantine.defer(upload.id);
        return { status: 'pending', ownableId: upload.ownableId, expiresAt: upload.expiresAt };
      }
      await this.quarantine.reject(upload.id, 'PROMOTION_REPLAY_REJECTED', error instanceof Error ? error.message : String(error));
      await this.quarantine.cleanupPrivateObject(upload);
      return null;
    }
  }

  async promoteQuarantinedUploads(): Promise<void> {
    await this.quarantine.cleanup();
    for (const upload of await this.quarantine.claimForPromotion()) {
      await this.promoteQuarantinedUpload(upload);
    }
  }

  async uploadOwnable(
    buffer: Uint8Array,
    network: HubNetworkContext,
    signer?: SignerIdentity,
    verbose = false,
  ): Promise<any> {
    if (buffer.byteLength > 268435456) {
      throw new CapacityError(413, 'UPLOAD_TOO_LARGE', 'Upload exceeds the 268435456 byte limit');
    }
    const processingStartedAt = Date.now();
    const release = await this.quarantine.acquireProcessing();
    let staged: QuarantinedOwnableUpload;
    try {
      const prepared = await this.prepareUpload(buffer, signer, verbose);
      if (prepared.ownerNetwork !== network.caip2) {
        throw new UserError(`Ownable network ${prepared.ownerNetwork} does not match route network ${network.slug}`);
      }
      const exact = await this.quarantine.findExactRetry(prepared.uploadDigest);
      if (exact.pending) {
        if (exact.pending.ownableId !== prepared.ownableId) {
          throw new ConflictError('OWNABLE_UPLOAD_CONFLICT', 'A conflicting upload already exists for this Ownable');
        }
        return { status: 'pending', ownableId: exact.pending.ownableId, expiresAt: exact.pending.expiresAt } satisfies PendingUploadResult;
      }
      if (exact.available) {
        if (exact.available.ownableId !== prepared.ownableId) {
          throw new ConflictError('OWNABLE_UPLOAD_CONFLICT', 'A conflicting upload already exists for this Ownable');
        }
        const stored = await this.getOwnableRecordByOwnableId(exact.available.ownableId);
        if (!stored) throw new NotFoundError('Ownable is not available on this network');
        await this.assertStoredOwnableNetwork(stored, network);
        return { status: 'available', created: false, ownableId: exact.available.ownableId, cid: exact.available.cid } satisfies AvailableUploadResult;
      }
      const existing = await this.hubState.getOwnableBySubjectId(prepared.subjectId);
      if (existing && !(await this.isStrictSuccessor(existing, prepared.eventChainBuffer))) {
        throw new ConflictError('OWNABLE_UPLOAD_CONFLICT', 'A conflicting upload already exists for this Ownable');
      }
      let pending: boolean;
      try {
        const replayState = await this.replayOwnable(
          prepared.cid,
          prepared.eventChainBuffer,
          prepared.packageFiles,
          prepared.attachments,
          network,
        );
        pending = this.hasOnlyMissingAnchorEvidence(replayState);
        if (!pending) this.assertReplayVerification(replayState);
      } catch (error) {
        if (!(error instanceof ConsumptionEvidencePendingError)) throw error;
        pending = true;
      }
      staged = await this.quarantine.stage(
        {
          ownableId: prepared.ownableId,
          subjectId: prepared.subjectId,
          packageCid: prepared.cid,
          uploadDigest: prepared.uploadDigest,
          compressedBytes: buffer.byteLength,
          expandedBytes: prepared.expandedBytes,
          eventChainDigest: prepared.eventChainDigest,
          previousOwnerAddress: prepared.previousOwnerAddress,
        },
        buffer,
        processingStartedAt,
      );
      if (pending) {
        return { status: 'pending', ownableId: staged.ownableId, expiresAt: staged.expiresAt } satisfies PendingUploadResult;
      }
    } finally {
      await release();
    }
    const claimed = await this.quarantine.claim(staged.id);
    const result = claimed ? await this.promoteQuarantinedUpload(claimed) : null;
    if (!result) {
      throw new UserError('Unable to publish verified Ownable');
    }
    return result;
  }

  async downloadOwnable(ownableId: string, network: HubNetworkContext): Promise<StreamableFile> {
    const record = await this.getOwnableRecordByOwnableId(ownableId);
    if (!record) throw new NotFoundError(`Ownable bundle with id ${ownableId} not available on this hub`);
    await this.assertStoredOwnableNetwork(record, network);
    if (!(await this.existsOwnableChain(record.id, record.packageCid, record.chainStorageKey))) {
      throw new NotFoundError(`Ownable bundle with id ${ownableId} not available on this hub`);
    }
    if (!(await this.existsPkg(record.packageCid))) {
      throw new NotFoundError(`Ownable package with id ${ownableId} not available on this hub`);
    }

    const { eventChainBuffer, files, attachments } = await this.readStoredArchive(record.id, record.packageCid, record.chainStorageKey);
    const replayState = await this.replayOwnable(
      record.packageCid, eventChainBuffer, files, attachments, network, true,
    ).catch(requireStoredEvidence);
    this.assertReplayVerification(replayState);

    const content = await createZip([
      ...files,
      [CANONICAL_CHAIN_FILENAME, serializeChainBuffer(eventChainBuffer)],
      ...attachmentEntries(replayState.referencedAttachments),
    ]);
    return new StreamableFile(Readable.from(content));
  }

  async downloadOwnableChain(ownableId: string): Promise<Buffer> {
    const record = await this.getOwnableRecordByOwnableId(ownableId);
    if (!record) throw new UserError(`Ownable chain with id ${ownableId} not available on this hub`);
    if (!(await this.existsOwnableChain(record.id, record.packageCid, record.chainStorageKey))) {
      throw new UserError(`Ownable chain with id ${ownableId} not available on this hub`);
    }
    return await this.storage.getEventChain(record.id, record.packageCid, record.chainStorageKey);
  }

  async getAvailableOwnables(ownerAddress: string, network: HubNetworkContext): Promise<{
    owner: string;
    entries: AvailableOwnableEntry[];
  }> {
    const localDiscovery = this.config.isLocalDevRecipientDiscoveryEnabled();
    if (!localDiscovery && !this.config.isPublicTestnetNftDiscoveryEnabled(network)) {
      throw new UserError('RECIPIENT_DISCOVERY_DISABLED');
    }

    const normalizedOwnerAccount = this.ownerAccountForAddress(ownerAddress, network);
    const rows = localDiscovery
      ? await this.hubState.listAvailableOwnablesByOwnerAccount(normalizedOwnerAccount)
      : await this.hubState.listAvailableOwnablesByOwnerAccount(normalizedOwnerAccount, true);
    const entries = await Promise.all(
      rows.map(async (row): Promise<AvailableOwnableEntry> => {
        const metadata = await this.readAvailableOwnablePackageMetadata(row.packageCid);
        const storedOwnableId = row.ownableIdentity ?? (await this.readStoredOwnableId(row.ownableId, row.packageCid, row.chainStorageKey));
        return {
          id: storedOwnableId,
          title: metadata.title,
          ...(metadata.description ? { description: metadata.description } : {}),
          ...(row.issuerAddress ? { issuer: row.issuerAddress } : {}),
          availableAt: row.availableAt,
          package: {
            cid: row.packageCid,
            thumbnailUrl: metadata.thumbnailUrl ?? null,
          },
        };
      }),
    );

    return {
      owner: normalizedOwnerAccount,
      entries,
    };
  }

  private normalizeOwnableIds(ownableIdsInput: string[] | string | undefined): string[] {
    const ownableIds = (Array.isArray(ownableIdsInput) ? ownableIdsInput : ownableIdsInput ? [ownableIdsInput] : [])
      .map((ownableId) => ownableId.trim())
      .filter(Boolean);
    if (!ownableIds.length) {
      throw new UserError('ownableId is required');
    }
    return Array.from(new Set(ownableIds));
  }

  private normalizeFromBlock(fromBlockInput: string | string[] | undefined): bigint {
    if (fromBlockInput === undefined) return 0n;
    if (Array.isArray(fromBlockInput)) {
      throw new UserError('fromBlock must be a non-negative integer');
    }
    const candidate = fromBlockInput.trim();
    if (!/^\d+$/.test(candidate)) {
      throw new UserError('fromBlock must be a non-negative integer');
    }
    return BigInt(candidate);
  }

  private publicEventStreamDedupKey(subjectId: string, publicEvent: IndexedPublicEvent): string {
    return [
      subjectId.toLowerCase(),
      publicEvent.blockNumber,
      publicEvent.transactionHash.toLowerCase(),
      publicEvent.transactionIndex,
      publicEvent.logIndex,
    ].join(':');
  }

  private async listIndexedPublicEventsForOwnable(
    ownableId: string,
    network: HubNetworkContext,
  ): Promise<IndexedPublicEvent[]> {
    return (
      await this.hubState.listIndexedPublicEventsBySubjectId(
        this.publicEventSubjectId(ownableId),
        this.indexedIdentity(network),
      )
    )
      .map((row) => this.toIndexedPublicEvent(row))
      .filter((event): event is IndexedPublicEvent => Boolean(event));
  }

  private matchesPublicEventIdentity(message: LiveIndexedPublicEvent, identity: IndexedEventIdentity): boolean {
    return (
      message.slotName === identity.slotName &&
      message.chainId === identity.chainId &&
      message.anchorContractAddress.toLowerCase() === identity.anchorContractAddress
    );
  }

}
