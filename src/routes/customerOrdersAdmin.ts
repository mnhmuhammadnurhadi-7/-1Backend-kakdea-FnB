import { Router, Response } from 'express';
import {
  AksiLog,
  ArahTransaksi,
  Prisma,
  SumberInput,
  StatusPembayaran,
  StatusPesananPelanggan,
} from '@prisma/client';
import { authenticate, authorizeRoles, AuthRequest } from '../middleware/auth';
import prisma from '../utils/database';
import { errorResponse, successResponse } from '../utils/response';
import { notifyAllStaff, notifyCustomer } from '../services/notificationService';
import { syncPendingMidtransOrders } from '../services/midtransPollerService';
import { generateReadableTransactionCode } from '../utils/transactionCode';

const STATUS_NOTIF_COPY: Record<string, { judul: string; pesan: (kode: string) => string }> = {
  MENUNGGU_KONFIRMASI: {
    judul: 'Menunggu Konfirmasi',
    pesan: (kode) => `Pesanan #${kode} menunggu konfirmasi dapur SOJU.`,
  },
  DIPROSES: {
    judul: 'Pesanan Sedang Diproses',
    pesan: (kode) => `Pesanan #${kode} telah dikonfirmasi dan sedang disiapkan oleh dapur SOJU.`,
  },
  SELESAI: {
    judul: 'Pesanan Selesai',
    pesan: (kode) => `Pesanan #${kode} telah selesai. Terima kasih telah berbelanja di SOJU!`,
  },
  DIBATALKAN: {
    judul: 'Pesanan Dibatalkan',
    pesan: (kode) => `Pesanan #${kode} dibatalkan. Hubungi admin SOJU jika memerlukan bantuan.`,
  },
};

const router = Router();
router.use(authenticate, authorizeRoles('ADMIN', 'SUPER_ADMIN'));

router.get('/', async (req: AuthRequest, res: Response, next) => {
  try {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const shouldSync = req.query.sync === '1' || req.query.sync === 'true';
    const validStatuses = ['MENUNGGU_KONFIRMASI', 'DIPROSES', 'SELESAI', 'DIBATALKAN'];
    if (status && !validStatuses.includes(status)) throw errorResponse('Status pesanan tidak valid');

    if (shouldSync) {
      await syncPendingMidtransOrders({ limit: 10, timeoutMs: 2500 }).catch(() => {});
    }

    const pesanan = await prisma.pesananPelanggan.findMany({
      where: status ? { status: status as any } : undefined,
      include: { pelanggan: { select: { id: true, nama: true, email: true, noTelepon: true } }, item: true },
      orderBy: { dibuatPada: 'desc' },
      take: 200,
    });
    res.json(successResponse(pesanan));
  } catch (error) { next(error); }
});

router.patch('/:id/status', async (req: AuthRequest, res: Response, next) => {
  try {
    const id = Number(req.params.id);
    const status = req.body?.status;
    const validStatuses = ['MENUNGGU_KONFIRMASI', 'DIPROSES', 'SELESAI', 'DIBATALKAN'];
    if (!Number.isInteger(id) || id < 1 || !validStatuses.includes(status)) throw errorResponse('ID atau status pesanan tidak valid');
    const exists = await prisma.pesananPelanggan.findUnique({
      where: { id },
      select: { id: true, paymentStatus: true, status: true },
    });
    if (!exists) throw errorResponse('Pesanan tidak ditemukan', 404);
    if (status === 'SELESAI' && exists.paymentStatus !== 'PAID') {
      throw errorResponse(
        'Pesanan belum lunas dibayar. Tunggu pembayaran terverifikasi lunas sebelum menandai selesai.',
        409
      );
    }
    const updated = await prisma.pesananPelanggan.update({
      where: { id },
      data: { status },
      include: { pelanggan: { select: { id: true, nama: true, email: true, noTelepon: true } }, item: true },
    });

    if (updated.pelangganId) {
      const copy = STATUS_NOTIF_COPY[status] ?? {
        judul: 'Status Pesanan Diperbarui',
        pesan: (kode: string) => `Status pesanan #${kode} diperbarui menjadi ${status}.`,
      };
      void notifyCustomer(updated.pelangganId, {
        tipe: 'STATUS_PESANAN',
        judul: `${copy.judul} #${updated.kode}`,
        pesan: copy.pesan(updated.kode),
        actionUrl: `/dashboard-customer/pesanan?kode=${encodeURIComponent(updated.kode)}`,
        meta: { pesananId: updated.id, kode: updated.kode, status },
      });
    }

    res.json(successResponse(updated, 'Status pesanan diperbarui'));
  } catch (error) { next(error); }
});

// Catat pembayaran yang sudah diverifikasi di luar Midtrans. Akses khusus Super Admin.
router.post(
  '/:id/mark-paid-manual',
  authorizeRoles('SUPER_ADMIN'),
  async (req: AuthRequest, res: Response, next) => {
    try {
    const id = Number(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim() : '';

    if (!Number.isInteger(id) || id < 1) throw errorResponse('ID pesanan tidak valid');
    if (reason.length < 5 || reason.length > 500) throw errorResponse('Alasan wajib diisi (5–500 karakter)');
    if (reference.length < 3 || reference.length > 120) throw errorResponse('Referensi pembayaran wajib diisi (3–120 karakter)');
    if (!req.user) throw errorResponse('Sesi Super Admin tidak valid', 401);

    const result = await prisma.$transaction(async (tx) => {
      const order = await tx.pesananPelanggan.findUnique({ where: { id } });
      if (!order) throw errorResponse('Pesanan tidak ditemukan', 404);
      if (order.paymentStatus !== StatusPembayaran.PENDING) {
        throw errorResponse(`Pelunasan manual hanya untuk pembayaran PENDING. Status saat ini: ${order.paymentStatus}.`, 409);
      }
      if (order.status === StatusPesananPelanggan.DIBATALKAN) {
        throw errorResponse('Pesanan yang dibatalkan tidak dapat dilunasi manual.', 409);
      }

      // Klaim bersyarat mencegah pelunasan ganda saat webhook Midtrans datang bersamaan.
      const claimed = await tx.pesananPelanggan.updateMany({
        where: {
          id,
          paymentStatus: StatusPembayaran.PENDING,
          status: { not: StatusPesananPelanggan.DIBATALKAN },
        },
        data: {
          paymentStatus: StatusPembayaran.PAID,
          paymentMethod: 'manual',
          paidAt: new Date(),
        },
      });
      if (claimed.count !== 1) {
        throw errorResponse('Status pembayaran berubah. Muat ulang pesanan dan periksa kembali.', 409);
      }

      const incomeType = await tx.jenisTransaksi.findFirst({
        where: { aktif: true, arah: ArahTransaksi.PEMASUKAN },
        orderBy: [{ isBawaan: 'desc' }, { id: 'asc' }],
      });
      if (!incomeType) {
        throw errorResponse('Kategori pemasukan aktif tidak ditemukan. Pelunasan tidak disimpan.', 409);
      }

      const now = new Date();
      const baseCode = await generateReadableTransactionCode(tx, ArahTransaksi.PEMASUKAN, now, order.kode);
      let transactionCode = baseCode;
      let ledgerEntry: { id: number; kode: string };
      const ledgerData = (kode: string) => ({
        kode,
        tanggal: now,
        unitBisnis: incomeType.unitBisnis || 'Storefront',
        jenisTransaksiId: incomeType.id,
        namaTransaksi: incomeType.namaTransaksi,
        detail: `Pelunasan manual Pesanan #${order.kode} - ${order.namaPenerima}`,
        jenisKas: 'Pembayaran manual',
        nominal: order.total,
        sumberInput: SumberInput.MANUAL,
        dibuatOleh: req.user!.id,
        customData: {
          pesananKode: order.kode,
          metode: 'manual',
          referensi: reference,
          alasan: reason,
        } as Prisma.InputJsonValue,
      });

      try {
        ledgerEntry = await tx.transaksi.create({ data: ledgerData(transactionCode) });
      } catch (error: any) {
        if (error?.code !== 'P2002') throw error;
        transactionCode = `${baseCode}-${order.id}`.slice(0, 30);
        ledgerEntry = await tx.transaksi.create({ data: ledgerData(transactionCode) });
      }

      await tx.logAudit.create({
        data: {
          penggunaId: req.user!.id,
          tabelTarget: 'pesanan_pelanggan',
          targetId: order.id,
          aksi: AksiLog.UBAH,
          sumber: SumberInput.MANUAL,
          command: 'MARK_PAID_MANUAL',
          labelRecord: order.kode,
          detail: `Pelunasan manual; referensi ${reference}; alasan: ${reason}`.slice(0, 255),
          dataSebelum: JSON.stringify({ paymentStatus: order.paymentStatus, paymentMethod: order.paymentMethod }),
          dataSesudah: JSON.stringify({
            paymentStatus: StatusPembayaran.PAID,
            paymentMethod: 'manual',
            reference,
            reason,
            transactionCode: ledgerEntry.kode,
          }),
        },
      });

      const updatedOrder = await tx.pesananPelanggan.findUniqueOrThrow({
        where: { id },
        include: { pelanggan: { select: { id: true, nama: true, email: true, noTelepon: true } }, item: true },
      });
      return { order: updatedOrder, transactionCode: ledgerEntry.kode };
    });

    const formattedTotal = `Rp ${Number(result.order.total).toLocaleString('id-ID')}`;
    void notifyAllStaff({
      tipe: 'PEMBAYARAN_LUNAS',
      judul: `Pembayaran Manual Lunas #${result.order.kode}`,
      pesan: `${formattedTotal} dicatat lunas manual oleh Super Admin. Referensi: ${reference}.`,
      actionUrl: `/dashboard/orders?kode=${encodeURIComponent(result.order.kode)}`,
      meta: { pesananId: result.order.id, kode: result.order.kode, paymentMethod: 'manual', transactionCode: result.transactionCode },
    });
    if (result.order.pelangganId) {
      void notifyCustomer(result.order.pelangganId, {
        tipe: 'PEMBAYARAN_LUNAS',
        judul: `Pembayaran Lunas #${result.order.kode}`,
        pesan: `Pembayaran ${formattedTotal} telah dikonfirmasi oleh SOJU. Pesanan menunggu konfirmasi dapur.`,
        actionUrl: `/dashboard-customer/pesanan?kode=${encodeURIComponent(result.order.kode)}`,
        meta: { pesananId: result.order.id, kode: result.order.kode, paymentMethod: 'manual' },
      });
    }

    res.json(successResponse(result.order, 'Pembayaran dicatat lunas secara manual'));
    } catch (error) {
      next(error);
    }
  }
);

export default router;
