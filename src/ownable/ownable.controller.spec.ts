import { INestApplication, StreamableFile } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import JSZip from 'jszip';
import request from 'supertest';
import { AppModule } from '../app.module';
import { OwnableController } from './ownable.controller';
import { NotFoundError, UserError } from '../interfaces/error';
import { OwnableService } from './ownable.service';
import { OwnableTransportService } from './ownable-transport.service';
import { QuarantineService } from '../quarantine/quarantine.service';
import { of } from 'rxjs';
import { configureApp } from '../app.bootstrap';
import { ConfigService } from '../common/config/config.service';

jest.mock('eqty-core', () => require('../test-mocks/eqty-core.ts'));
jest.mock('@ownables/core', () => ({
  evaluateReplayFreshness: jest.fn(),
  OwnableService: class {},
  EventChainService: class {},
  AnchorValidationService: class {},
  PublicEventReplayService: class {},
}));
jest.mock('@ownables/core/utils', () => ({
  calculateOwnablePackageCid: jest.fn(),
}));
jest.mock('@ownables/platform-node', () => ({
  NodePackageAssetIO: class {},
  NodeSandboxOwnableRPC: class {},
}));

describe('OwnableController', () => {
  const baseSepolia = {
    slug: 'base-sepolia',
    caip2: 'eip155:84532',
    chainId: '84532',
    slotName: 'testnet',
    rpcUrl: 'https://base-sepolia.example.test',
  } as const;
  const createController = (ownableService: any) =>
    new OwnableController(ownableService, { resolveHubNetwork: jest.fn(() => baseSepolia) } as any);

  const binaryParser = (res: any, callback: (err: Error | null, body: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
    res.on('error', (err: Error) => callback(err, Buffer.alloc(0)));
  };

  const buildRes = () => {
    const res: any = {};
    res.status = jest.fn(() => res);
    res.location = jest.fn(() => res);
    res.send = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };

  it('keeps upload endpoint public and accepts valid uploads without signer', async () => {
    const ownableService = {
      uploadOwnable: jest.fn().mockResolvedValue({ ownableId: 'ownable/id', cid: 'cid-1' }),
    } as any;
    const controller = createController(ownableService);

    const req: any = { file: { buffer: Buffer.from('zip') } };
    const res = buildRes();

    await controller.uploadOwnable('base-sepolia', req, res, undefined);

    expect(ownableService.uploadOwnable).toHaveBeenCalledWith(req.file.buffer, baseSepolia, undefined, true);
    expect(res.location).toHaveBeenCalledWith('/base-sepolia/ownables/ownable%2Fid');
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('returns a non-public pending upload result without a Location header', async () => {
    const ownableService = {
      uploadOwnable: jest.fn().mockResolvedValue({ status: 'pending', ownableId: 'ownable-1', expiresAt: '2026-11-03T00:00:00.000Z' }),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.uploadOwnable('base-sepolia', { file: { buffer: Buffer.from('zip') } } as any, res, undefined);

    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.location).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ status: 'pending', ownableId: 'ownable-1', expiresAt: '2026-11-03T00:00:00.000Z' });
  });

  it('returns 200 for an identical accepted upload retry', async () => {
    const ownableService = {
      uploadOwnable: jest.fn().mockResolvedValue({ status: 'available', created: false, ownableId: 'ownable-1', cid: 'cid-1' }),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.uploadOwnable('base-sepolia', { file: { buffer: Buffer.from('zip') } } as any, res, undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.location).not.toHaveBeenCalled();
  });

  it('maps malformed upload archives to 400 client rejection', async () => {
    const ownableService = {
      uploadOwnable: jest
        .fn()
        .mockRejectedValue(new UserError("Invalid package: 'chain.json' and 'eventChain.json' differ")),
    } as any;
    const controller = createController(ownableService);

    const req: any = { file: { buffer: Buffer.from('zip') } };
    const res = buildRes();

    await controller.uploadOwnable('base-sepolia', req, res, undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith("Invalid package: 'chain.json' and 'eventChain.json' differ");
  });

  it('rejects a missing multipart file with the existing 400 response', async () => {
    const controller = createController({ uploadOwnable: jest.fn() } as any);
    const res = buildRes();

    await controller.uploadOwnable('base-sepolia', {} as any, res, undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith('Failed to read data from HTTP request');
  });

  it('maps unsupported runtime uploads to 400 client rejection', async () => {
    const ownableService = {
      uploadOwnable: jest
        .fn()
        .mockRejectedValue(
          new UserError(
            "Invalid package: unsupported Ownable runtime in 'ownable_bg.wasm'. Expected raw-ABI exports with no wasm imports; found unsupported imports from module(s): wbg",
          ),
        ),
    } as any;
    const controller = createController(ownableService);

    const req: any = { file: { buffer: Buffer.from('zip') } };
    const res = buildRes();

    await controller.uploadOwnable('base-sepolia', req, res, undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.send).toHaveBeenCalledWith(
      "Invalid package: unsupported Ownable runtime in 'ownable_bg.wasm'. Expected raw-ABI exports with no wasm imports; found unsupported imports from module(s): wbg",
    );
  });

  it('exports verification endpoint with ignored public event metadata', async () => {
    const verification = {
      ownableId: 'ownable-1',
      packageCid: 'cid-1',
      verified: true,
      owner: '0xowner',
      ownerAccount: 'eip155:84532:0xowner',
      freshness: { stale: false, missingReplayKeys: [], latestReplayKey: '0xa:1' },
      anchorVerification: { verified: true, anchors: { '0x1': '0xaaa' }, map: { '0x1': '0x2' }, details: {} },
      ignoredPublicEvents: [{ replayKey: '0xb:2', transactionHash: '0xb', logIndex: 2, reason: 'register_failed' }],
    };
    const ownableService = {
      getOwnableVerification: jest.fn().mockResolvedValue(verification),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.verification('base-sepolia', { params: { id: 'ownable-1' } } as any, res);

    expect(ownableService.getOwnableVerification).toHaveBeenCalledWith('ownable-1', baseSepolia);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(verification);
  });

  it('exports the dedicated public-events snapshot endpoint', async () => {
    const publicEvents = {
      ownableId: 'ownable-1',
      publicEvents: [
        {
          source: '0x00000000000000000000000000000000000000bb',
          eventType: 'transfer',
          data: '0x01',
          blockNumber: 11,
          transactionHash: '0xbbb',
          transactionIndex: 0,
          logIndex: 3,
          timestamp: 42,
        },
      ],
    };
    const ownableService = {
      getOwnablePublicEvents: jest.fn().mockResolvedValue(publicEvents),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.publicEvents('base-sepolia', { params: { id: 'ownable-1' } } as any, res);

    expect(ownableService.getOwnablePublicEvents).toHaveBeenCalledWith('ownable-1', baseSepolia);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(publicEvents);
  });

  it('maps stale download to explicit stale client contract', async () => {
    const ownableService = {
      downloadOwnable: jest.fn().mockRejectedValue(new UserError('STALE_OWNABLE missingReplayKeys=0xaaa:1')),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.download('base-sepolia', { params: { id: 'ownable-1' } } as any, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('preserves the domain message for an unregistered Ownable bundle', async () => {
    const ownableService = {
      downloadOwnable: jest.fn().mockRejectedValue(new NotFoundError('Ownable bundle with id ownable-1 not available on this hub')),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.download('base-sepolia', { params: { id: 'ownable-1' } } as any, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.send).toHaveBeenCalledWith('Ownable bundle with id ownable-1 not available on this hub');
  });

  it('preserves the distinct domain message for an Ownable on another network', async () => {
    const ownableService = {
      getOwnableVerification: jest.fn().mockRejectedValue(new NotFoundError('Ownable is not available on this network')),
    } as any;
    const controller = createController(ownableService);
    const res = buildRes();

    await controller.verification('base', { params: { id: 'ownable-1' } } as any, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.send).toHaveBeenCalledWith('Ownable is not available on this network');
  });

  it('streams a non-empty zip body for GET /ownables/:id/bundle over HTTP', async () => {
    const zip = new JSZip();
    zip.file('chain.json', JSON.stringify({ cid: 'cid-1' }));
    const zipBuffer = Buffer.from(await zip.generateAsync({ type: 'uint8array' }));
    const ownableService = {
      downloadOwnable: jest.fn().mockResolvedValue(new StreamableFile(zipBuffer)),
    } as any;

    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [OwnableController],
      providers: [
        { provide: OwnableService, useValue: ownableService },
        { provide: ConfigService, useValue: { resolveHubNetwork: jest.fn(() => baseSepolia) } },
        { provide: QuarantineService, useValue: { acquireIngress: jest.fn(async () => async () => undefined) } },
      ],
    }).compile();

    let app: INestApplication | undefined;

    try {
      app = moduleFixture.createNestApplication();
      await app.init();

      const response = await request(app.getHttpServer())
        .get('/base-sepolia/ownables/ownable-1/bundle')
        .buffer(true)
        .parse(binaryParser)
        .expect(200)
        .expect('Content-Type', /application\/zip/);

      expect(ownableService.downloadOwnable).toHaveBeenCalledWith('ownable-1', baseSepolia);
      expect(response.body).toBeInstanceOf(Buffer);
      expect(response.body.length).toBeGreaterThan(0);

      const archive = await new JSZip().loadAsync(response.body);
      expect(archive.file('chain.json')).toBeTruthy();
      expect(archive.file('eventChain.json')).toBeNull();
    } finally {
      await app?.close();
    }
  });
});

describe('Story #21 network resource route behavior', () => {
  const ownableService = {
    getAvailableOwnables: jest.fn(),
    streamOwnablePublicEvents: jest.fn(),
    streamAvailableOwnables: jest.fn(),
  };
  const ownableTransport = {
    watchPublicEvents: jest.fn(),
    watchAvailableOwnables: jest.fn(),
    publishPublicEvent: jest.fn(),
    publishAvailableOwnable: jest.fn(),
    onModuleInit: jest.fn(),
    onModuleDestroy: jest.fn(),
  };

  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL =
      process.env.DATABASE_URL || 'postgres://planner:planner@127.0.0.1:5432/ownables_hub_test';
    process.env.SIGNER_MNEMONIC =
      process.env.SIGNER_MNEMONIC || 'test test test test test test test test test test test junk';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(OwnableService)
      .useValue(ownableService)
      .overrideProvider(OwnableTransportService)
      .useValue(ownableTransport)
      .compile();

    app = moduleRef.createNestApplication();
    await configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(() => {
    ownableService.getAvailableOwnables.mockReset();
    ownableService.streamOwnablePublicEvents.mockReset();
    ownableService.streamAvailableOwnables.mockReset();
    ownableTransport.watchPublicEvents.mockReset();
    ownableTransport.watchAvailableOwnables.mockReset();
    ownableTransport.publishPublicEvent.mockReset();
    ownableTransport.publishAvailableOwnable.mockReset();
    ownableTransport.onModuleInit.mockReset();
    ownableTransport.onModuleDestroy.mockReset();
  });

  it('serves recipient discovery without SIWE auth on the canonical route', async () => {
    ownableService.getAvailableOwnables.mockResolvedValue({
      owner: 'eip155:84532:0xabc',
      entries: [
        {
          id: '0x11',
          title: 'Potion',
          description: 'Recovered from the stored package.',
          issuer: '0xissuer',
          availableAt: '2026-06-07T10:02:00.000Z',
          package: {
            cid: 'cid-1',
            thumbnailUrl: 'https://example.com/potion.png',
          },
        },
      ],
    });

    await request(app.getHttpServer())
      .get('/base-sepolia/inbox/0xabc')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({
          owner: 'eip155:84532:0xabc',
          entries: [
            {
              id: '0x11',
              title: 'Potion',
              description: 'Recovered from the stored package.',
              issuer: '0xissuer',
              availableAt: '2026-06-07T10:02:00.000Z',
              package: {
                cid: 'cid-1',
                thumbnailUrl: 'https://example.com/potion.png',
              },
            },
          ],
        });
        expect(body).not.toHaveProperty('ownerAccount');
        expect(body.entries[0]).not.toHaveProperty('import');
        expect(body.entries[0]).not.toHaveProperty('availabilityKey');
        expect(body.entries[0]).not.toHaveProperty('subjectId');
        expect(body.entries[0]).not.toHaveProperty('ownerStateVersion');
      });

    expect(ownableService.getAvailableOwnables).toHaveBeenCalledWith(
      '0xabc',
      expect.objectContaining({ slug: 'base-sepolia', caip2: 'eip155:84532' }),
    );
  });

  it('returns 404 when recipient discovery is disabled', async () => {
    ownableService.getAvailableOwnables.mockRejectedValue(new UserError('RECIPIENT_DISCOVERY_DISABLED'));

    await request(app.getHttpServer())
      .get('/base-sepolia/inbox/0xabc')
      .expect(404);
  });

  it('returns 400 when owner is missing or malformed', async () => {
    ownableService.getAvailableOwnables.mockRejectedValueOnce(new UserError('owner must be a valid CAIP-10 account'));
    await request(app.getHttpServer()).get('/base-sepolia/inbox/not-an-address').expect(400);
  });

  it('rejects an unsupported route network before invoking the service', async () => {
    await request(app.getHttpServer()).get('/unsupported/inbox/0xabc').expect(400);
    expect(ownableService.getAvailableOwnables).not.toHaveBeenCalled();
  });

  it('streams public events over SSE with repeated ownableId params and one named event', async () => {
    ownableService.streamOwnablePublicEvents.mockResolvedValue(
      of(
        {
          type: 'public-event',
          data: {
            ownableId: 'ownable-1',
            publicEvent: {
              source: '0x00000000000000000000000000000000000000bb',
              eventType: 'transfer',
              data: '0x01',
              blockNumber: 11,
              transactionHash: '0xbbb',
              transactionIndex: 0,
              logIndex: 3,
              timestamp: 42,
            },
          },
        },
        {
          type: 'public-event',
          data: {
            ownableId: 'ownable-2',
            publicEvent: {
              source: '0x00000000000000000000000000000000000000cc',
              eventType: 'mint',
              data: '0x02',
              blockNumber: 12,
              transactionHash: '0xccc',
              transactionIndex: 1,
              logIndex: 0,
              timestamp: 43,
            },
          },
        },
      ),
    );

    const response = await request(app.getHttpServer())
      .get('/base-sepolia/streams/public-events')
      .query({ ownableId: ['ownable-1', 'ownable-2'], fromBlock: '11' })
      .buffer(true)
      .parse((res, callback) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => callback(null, body));
        res.on('error', (err) => callback(err, body));
      })
      .expect(200)
      .expect('Content-Type', /text\/event-stream/);

    expect(ownableService.streamOwnablePublicEvents).toHaveBeenCalledWith(
      ['ownable-1', 'ownable-2'],
      '11',
      expect.objectContaining({ slug: 'base-sepolia', caip2: 'eip155:84532' }),
    );
    expect(response.body).toContain('event: public-event');
    expect(response.body).toContain('"ownableId":"ownable-1"');
    expect(response.body).toContain('"ownableId":"ownable-2"');
  });

  it('rejects an unfiltered or malformed public-event request before opening a stream', async () => {
    ownableService.streamOwnablePublicEvents.mockRejectedValueOnce(new UserError('ownableId is required'));
    await request(app.getHttpServer()).get('/base-sepolia/streams/public-events').expect(400);

    ownableService.streamOwnablePublicEvents.mockRejectedValueOnce(new UserError('fromBlock must be a non-negative integer'));
    await request(app.getHttpServer()).get('/base-sepolia/streams/public-events').query({ ownableId: 'ownable-1', fromBlock: '-1' }).expect(400);
  });

  it('passes an omitted fromBlock through to the service default', async () => {
    ownableService.streamOwnablePublicEvents.mockResolvedValue(
      of({
        type: 'public-event',
        data: {
          ownableId: 'ownable-1',
          publicEvent: {
            source: '0x00000000000000000000000000000000000000bb',
            eventType: 'transfer',
            data: '0x01',
            blockNumber: 0,
            transactionHash: '0xaaa',
            transactionIndex: 0,
            logIndex: 0,
          },
        },
      }),
    );

    await request(app.getHttpServer())
      .get('/base-sepolia/streams/public-events')
      .query({ ownableId: 'ownable-1' })
      .expect(200)
      .expect('Content-Type', /text\/event-stream/);

    expect(ownableService.streamOwnablePublicEvents).toHaveBeenCalledWith(
      'ownable-1',
      undefined,
      expect.objectContaining({ slug: 'base-sepolia', caip2: 'eip155:84532' }),
    );
  });

  it('streams discovery updates over a separate live-only SSE route', async () => {
    ownableService.streamAvailableOwnables.mockReturnValue(
      of({
        type: 'available-ownable',
        data: {
          owner: 'eip155:84532:0xabc',
          entry: {
            id: '0x11',
            title: 'Potion',
            availableAt: '2026-06-07T10:02:00.000Z',
            package: {
              cid: 'cid-1',
              thumbnailUrl: 'https://example.com/potion.png',
            },
          },
        },
      }),
    );

    const response = await request(app.getHttpServer())
      .get('/base-sepolia/streams/inbox/0xabc')
      .buffer(true)
      .parse((res, callback) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => callback(null, body));
        res.on('error', (err) => callback(err, body));
      })
      .expect(200)
      .expect('Content-Type', /text\/event-stream/);

    expect(ownableService.streamAvailableOwnables).toHaveBeenCalledWith(
      '0xabc',
      expect.objectContaining({ slug: 'base-sepolia', caip2: 'eip155:84532' }),
    );
    expect(response.body).toContain('event: available-ownable');
    expect(response.body).toContain('"owner":"eip155:84532:0xabc"');
    expect(response.body).toContain('"id":"0x11"');
  });

  it('keeps removed legacy ownables routes absent', async () => {
    await request(app.getHttpServer()).post('/ownables/upload').expect(404);
    await request(app.getHttpServer()).get('/ownables/available').expect(404);
    await request(app.getHttpServer()).get('/ownables/available/stream').expect(404);
    await request(app.getHttpServer()).get('/ownables/public-events/stream').expect(404);
    await request(app.getHttpServer()).get('/ownables/serverinfo').expect(404);
    await request(app.getHttpServer()).get('/base-sepolia/ownables/ownable-1/chain').expect(404);
    await request(app.getHttpServer()).post('/packages').expect(404);
    await request(app.getHttpServer()).get('/packages/cid-1/download').expect(404);
    await request(app.getHttpServer())
      .get('/ownables/cid')
      .query({ network: 'eip155:84532', address: '0xabc', id: '1' })
      .expect(404);

    await request(app.getHttpServer()).get('/ownables/claim').query({ cid: 'cid-1' }).expect(404);

    await request(app.getHttpServer())
      .get('/ownables/proof')
      .query({ network: 'eip155:84532', address: '0xabc', id: '1' })
      .expect(404);

    await request(app.getHttpServer()).get('/base-sepolia/ownables/cid-1/events').expect(404);
  });

  it('keeps optional bearer parsing on migrated public routes', async () => {
    await request(app.getHttpServer())
      .get('/base-sepolia/inbox/0xabc')
      .set('Authorization', 'invalid')
      .expect(401);
  });

  it('publishes the canonical non-NFT inventory and excludes removed non-NFT paths', async () => {
    const response = await request(app.getHttpServer()).get('/api-docs-json').expect(200);
    const paths = response.body.paths as Record<string, unknown>;

    for (const path of [
      '/',
      '/info',
      '/health',
      '/auth/nonce',
      '/auth/verify',
      '/{network}/ownables',
      '/{network}/ownables/{id}/bundle',
      '/{network}/ownables/{id}/verification',
      '/{network}/ownables/{id}/public-events',
      '/{network}/inbox/{address}',
      '/{network}/streams/inbox/{address}',
      '/{network}/streams/public-events',
      '/{network}/hub/wallet',
    '/{network}/anchors/evidence',
    ]) {
      expect(paths[path]).toBeDefined();
    }

    for (const path of [
      '/packages',
      '/packages/{cid}/download',
      '/ownables/upload',
      '/ownables/{id}/chain',
      '/ownables/available',
      '/ownables/available/stream',
      '/ownables/public-events/stream',
      '/ownables/serverinfo',
    ]) {
      expect(paths[path]).toBeUndefined();
    }

    expect(Object.keys(paths).some((path) => path.startsWith('/ownables/'))).toBe(false);
  });
});
