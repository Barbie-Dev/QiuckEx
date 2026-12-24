import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, GoneException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TransactionsService } from './transactions.service';
import { StellarService } from '../stellar/stellar.service';
import { PrismaService } from '../prisma/prisma.service';

// Minimal XDR helpers for building test envelopes without external deps.
// These mirror the shapes the service decodes via stellar-sdk.
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  Transaction,
  FeeBumpTransaction,
} from 'stellar-sdk';

describe('TransactionsService - submission XDR policy validation (#736)', () => {
  let service: TransactionsService;
  let stellarService: { submitTransaction: jest.Mock };
  let configService: { get: jest.Mock };

  const QUICKEX_CONTRACT_ID =
    'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
  const TESTNET_PASSPHRASE = Networks.TESTNET;
  const MAINNET_PASSPHRASE = Networks.PUBLIC;

  const sourceKeypair = Keypair.random();
  const destinationKeypair = Keypair.random();
  const sourceAccount = new Account(sourceKeypair.publicKey(), '1');

  const buildTx = (
    build: (builder: TransactionBuilder) => TransactionBuilder,
    passphrase: string = TESTNET_PASSPHRASE,
  ): string => {
    const builder = new TransactionBuilder(sourceAccount, {
      fee: '100',
      networkPassphrase: passphrase,
    });
    const tx = build(builder).setTimeout(300).build();
    tx.sign(sourceKeypair);
    return tx.toXDR();
  };

  beforeEach(async () => {
    stellarService = { submitTransaction: jest.fn().mockResolvedValue({ hash: 'abc' }) };
    configService = {
      get: jest.fn((key: string) => {
        if (key === 'STELLAR_NETWORK_PASSPHRASE') return TESTNET_PASSPHRASE;
        if (key === 'QUICKEX_CONTRACT_ID') return QUICKEX_CONTRACT_ID;
        if (key === 'MAX_TRANSACTION_FEE') return '1000000';
        return undefined;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionsService,
        { provide: StellarService, useValue: stellarService },
        { provide: ConfigService, useValue: configService },
        { provide: PrismaService, useValue: {} },
      ],
    }).compile();

    service = module.get<TransactionsService>(TransactionsService);
  });

  describe('valid QuickEx transactions', () => {
    it('submits a valid payment transaction', async () => {
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.payment({
            destination: destinationKeypair.publicKey(),
            asset: Asset.native(),
            amount: '10',
          }),
        ),
      );

      await expect(service.submitTransaction(xdr)).resolves.toEqual({ hash: 'abc' });
      expect(stellarService.submitTransaction).toHaveBeenCalledWith(xdr);
    });

    it('submits a valid pathPaymentStrictReceive transaction', async () => {
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.pathPaymentStrictReceive({
            sendAsset: Asset.native(),
            sendMax: '10',
            destination: destinationKeypair.publicKey(),
            destAsset: Asset.native(),
            destAmount: '10',
          }),
        ),
      );

      await expect(service.submitTransaction(xdr)).resolves.toEqual({ hash: 'abc' });
    });

    it('submits a valid pathPaymentStrictSend transaction', async () => {
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.pathPaymentStrictSend({
            sendAsset: Asset.native(),
            sendAmount: '10',
            destination: destinationKeypair.publicKey(),
            destAsset: Asset.native(),
            destMin: '10',
          }),
        ),
      );

      await expect(service.submitTransaction(xdr)).resolves.toEqual({ hash: 'abc' });
    });

    it('submits a valid changeTrust transaction', async () => {
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.changeTrust({
            asset: new Asset('USD', sourceKeypair.publicKey()),
          }),
        ),
      );

      await expect(service.submitTransaction(xdr)).resolves.toEqual({ hash: 'abc' });
    });
  });

  describe('operation allowlist enforcement', () => {
    it('rejects accountMerge with 403 UNAUTHORIZED', async () => {
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.accountMerge({ destination: destinationKeypair.publicKey() }),
        ),
      );

      await expect(service.submitTransaction(xdr)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });

    it('rejects setOptions with 403 UNAUTHORIZED', async () => {
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.setOptions({ masterWeight: 0 }),
        ),
      );

      await expect(service.submitTransaction(xdr)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });

    it('rejects invokeHostFunction targeting a foreign contract', async () => {
      const foreignContract =
        'CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
      const xdr = buildTx((b) =>
        b.addOperation(
          Operation.invokeHostFunction({
            func: {
              switch: 0,
              invokeContract: {
                contractAddress: foreignContract,
                functionName: 'transfer',
                args: [],
              },
            } as any,
            auth: [],
          }),
        ),
      );

      await expect(service.submitTransaction(xdr)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('network passphrase validation', () => {
    it('rejects mainnet XDR submitted on testnet', async () => {
      const xdr = buildTx(
        (b) =>
          b.addOperation(
            Operation.payment({
              destination: destinationKeypair.publicKey(),
              asset: Asset.native(),
              amount: '10',
            }),
          ),
        MAINNET_PASSPHRASE,
      );

      await expect(service.submitTransaction(xdr)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('timebounds and fee ceiling validation', () => {
    it('rejects transactions without bounded maxTime', async () => {
      const builder = new TransactionBuilder(sourceAccount, {
        fee: '100',
        networkPassphrase: TESTNET_PASSPHRASE,
      });
      const tx = builder
        .addOperation(
          Operation.payment({
            destination: destinationKeypair.publicKey(),
            asset: Asset.native(),
            amount: '10',
          }),
        )
        .build();
      tx.sign(sourceKeypair);

      await expect(service.submitTransaction(tx.toXDR())).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });

    it('rejects expired transactions with 410 TRANSACTION_EXPIRED', async () => {
      const pastTime = Math.floor(Date.now() / 1000) - 60;
      const builder = new TransactionBuilder(sourceAccount, {
        fee: '100',
        networkPassphrase: TESTNET_PASSPHRASE,
        timebounds: { minTime: 0, maxTime: pastTime },
      });
      const tx = builder
        .addOperation(
          Operation.payment({
            destination: destinationKeypair.publicKey(),
            asset: Asset.native(),
            amount: '10',
          }),
        )
        .build();
      tx.sign(sourceKeypair);

      await expect(service.submitTransaction(tx.toXDR())).rejects.toBeInstanceOf(
        GoneException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });

    it('rejects transactions exceeding the fee ceiling', async () => {
      const builder = new TransactionBuilder(sourceAccount, {
        fee: '999999999',
        networkPassphrase: TESTNET_PASSPHRASE,
      });
      const tx = builder
        .addOperation(
          Operation.payment({
            destination: destinationKeypair.publicKey(),
            asset: Asset.native(),
            amount: '10',
          }),
        )
        .setTimeout(300)
        .build();
      tx.sign(sourceKeypair);

      await expect(service.submitTransaction(tx.toXDR())).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('malformed XDR handling', () => {
    it('rejects malformed XDR with 400 MALFORMED_XDR', async () => {
      await expect(service.submitTransaction('not-valid-xdr')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });

    it('rejects oversized XDR payloads', async () => {
      const oversized = 'A'.repeat(200_000);
      await expect(service.submitTransaction(oversized)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stellarService.submitTransaction).not.toHaveBeenCalled();
    });
  });
});
