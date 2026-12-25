import { ExternalLink, Link2, ShieldCheck, Clock3 } from 'lucide-react';
import { AMOY_TESTNET_NOTICE, WALLET_FUNDING_POL } from '@/lib/sandbox/config';
import type { ChainWalletView } from '@/lib/sandbox/chain';

/**
 * The real on-chain half of the wallet: the account's own Polygon Amoy
 * address, its live POL balance read from the chain, and the funding tx.
 *
 * This is a CUSTODIAL sandbox wallet — the platform generated the key and
 * holds it for the user. Amoy is a testnet, so the POL shown here is not money.
 */
export default function ChainWalletCard({ wallet }: { wallet: ChainWalletView }) {
  const funded = wallet.fundingStatus === 'funded';

  return (
    <div className="bg-white border-2 border-sangoma-green/20 rounded-3xl p-6 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h2 className="text-[10px] font-black uppercase text-gray-500 tracking-widest flex items-center gap-2">
          <Link2 size={14} /> On-chain wallet · Polygon Amoy
        </h2>
        <span className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[9px] font-black uppercase tracking-widest text-indigo-900">
          {AMOY_TESTNET_NOTICE}
        </span>
      </div>

      {wallet.address ? (
        <>
          <p className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-1">
            Your Amoy address
          </p>
          <a
            href={wallet.explorerAddressUrl ?? '#'}
            target="_blank"
            rel="noopener noreferrer"
            className="block font-mono text-[11px] sm:text-xs font-bold text-sangoma-green break-all hover:underline mb-4"
          >
            {wallet.address}
            <ExternalLink size={11} className="inline ml-1 -mt-0.5" aria-hidden />
          </a>

          <div className="grid grid-cols-2 gap-3">
            <div className="bg-[#faf9f6] rounded-2xl px-4 py-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-1">
                POL balance (live)
              </p>
              <p className="text-lg font-black text-sangoma-green">
                {wallet.polFormatted === null ? '—' : `${wallet.polFormatted} POL`}
              </p>
              <p className="text-[9px] font-bold text-gray-400 mt-0.5">
                {wallet.polFormatted === null
                  ? 'Chain read unavailable — retrying'
                  : 'Read from Amoy just now'}
              </p>
            </div>
            <div className="bg-[#faf9f6] rounded-2xl px-4 py-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-1">
                Platform funding
              </p>
              {funded ? (
                <>
                  <p className="text-lg font-black text-sangoma-green flex items-center gap-1.5">
                    <ShieldCheck size={16} /> Funded
                  </p>
                  <p className="text-[9px] font-bold text-gray-400 mt-0.5">
                    {WALLET_FUNDING_POL} test POL sent
                    {wallet.fundingBlock ? ` · block ${wallet.fundingBlock}` : ''}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-lg font-black text-amber-600 flex items-center gap-1.5">
                    <Clock3 size={16} /> Pending
                  </p>
                  <p className="text-[9px] font-bold text-gray-400 mt-0.5">
                    Your {WALLET_FUNDING_POL} test POL has not landed yet. We retry every
                    time this page loads.
                  </p>
                </>
              )}
            </div>
          </div>

          {wallet.fundingTxHash && (
            <div className="mt-3">
              <p className="text-[9px] font-black uppercase tracking-widest text-gray-400 mb-1">
                Funding transaction
              </p>
              <a
                href={wallet.explorerTxUrl ?? '#'}
                target="_blank"
                rel="noopener noreferrer"
                className="block font-mono text-[10px] font-bold text-sangoma-green break-all hover:underline"
              >
                {wallet.fundingTxHash}
                <ExternalLink size={10} className="inline ml-1 -mt-0.5" aria-hidden />
              </a>
            </div>
          )}

          {wallet.error && !funded && (
            <p className="mt-3 text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
              Funding is queued, not lost: {wallet.error}. We will try again on your next
              visit.
            </p>
          )}
        </>
      ) : (
        <p className="text-[11px] font-bold text-gray-500">
          Your Amoy address is being created. Reload this page in a moment.
        </p>
      )}

      <p className="mt-4 pt-3 border-t border-gray-100 text-[9px] font-bold text-gray-400 leading-relaxed">
        Custodial sandbox wallet — Sangoma generates and holds this key for you, so the
        address and its balances are yours on-chain but you cannot export the key.
        Amoy testnet — no monetary value.
      </p>
    </div>
  );
}
