import React, { useState, useEffect } from 'react';
import { apiFetch } from '../services/apiClient';

interface LiveBiddingShowcaseProps {
  biddingOverview?: {
    campaignTitle: string;
    slotCount: number;
    highestBid: number;
    minIncrement: number;
    minNextBid: number;
    leadingRestaurant: any;
    recentBids: any[];
    allRestaurants: {
      id: string;
      name: string;
      city: string;
      cuisine: string;
      activeBid: number;
      bidRank: number | null;
    }[];
  };
  onBidSuccess: () => Promise<void> | void;
  onSelectRestaurant: (id: string) => void;
  /** Restaurants the signed in account may bid for (omit for admins to allow all). */
  selectableRestaurantIds?: string[];
  compact?: boolean;
}

export const LiveBiddingShowcase: React.FC<LiveBiddingShowcaseProps> = ({
  biddingOverview,
  onBidSuccess,
  onSelectRestaurant,
  selectableRestaurantIds
}) => {
  const allRestaurants = biddingOverview?.allRestaurants || [];
  const biddableRestaurants = selectableRestaurantIds
    ? allRestaurants.filter(r => selectableRestaurantIds.includes(r.id))
    : allRestaurants;
  const minNextBid = biddingOverview?.minNextBid || 0.1;
  const highestBid = biddingOverview?.highestBid || 0;
  const minIncrement = biddingOverview?.minIncrement || 0.01;

  const [selectedRestId, setSelectedRestId] = useState<string>(
    biddableRestaurants[0]?.id || ''
  );
  const [bidAmount, setBidAmount] = useState<string>(minNextBid.toFixed(2));
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setBidAmount(minNextBid.toFixed(2));
  }, [minNextBid]);

  useEffect(() => {
    if (biddableRestaurants.length > 0 && !biddableRestaurants.some(r => r.id === selectedRestId)) {
      setSelectedRestId(biddableRestaurants[0].id);
    }
  }, [biddableRestaurants, selectedRestId]);

  if (!biddingOverview) return null;

  const submitBid = async (restaurantId: string, amount: number) => {
    if (!restaurantId || submittingId) return;
    setSubmittingId(restaurantId);
    setFeedback(null);
    try {
      const res = await apiFetch('/api/bidding/public-bid', {
        method: 'POST',
        body: JSON.stringify({
          restaurantId,
          amount,
          notes: 'Placement Ranking Bid'
        })
      });
      setFeedback({
        type: 'ok',
        text: `Bid updated. ${res.restaurantName} is now ranked #1 at $${Number(res.amount).toFixed(2)}.`
      });
      await onBidSuccess();
    } catch (err: any) {
      setFeedback({
        type: 'err',
        text: err?.message || 'Could not place bid.'
      });
    } finally {
      setSubmittingId(null);
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitBid(selectedRestId, Number(bidAmount));
  };

  const rankedRows = [...allRestaurants].sort((a, b) => {
    const diff = Number(b.activeBid || 0) - Number(a.activeBid || 0);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });

  return (
    <div className="space-y-6">
      {/* Clean Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">Placement Ranking</h1>
          <p className="text-sm rh-text-muted">
            Restaurants are listed in bid order. Higher bids appear first to customers, with zero commission on orders.
          </p>
        </div>

        <div className="flex items-center gap-6 rh-surface rounded-xl px-5 py-3 text-sm">
          <div>
            <span className="block text-[11px] font-medium rh-text-muted">Top Bid</span>
            <span className="text-lg font-bold tabular-nums">${highestBid.toFixed(2)}</span>
          </div>
          <div className="h-8 w-px bg-[#e4e1ee] dark:bg-[#322b47]"></div>
          <div>
            <span className="block text-[11px] font-medium rh-text-muted">Minimum Next Bid</span>
            <span className="text-lg font-bold tabular-nums text-[#7c3aed] dark:text-[#a78bfa]">
              ${minNextBid.toFixed(2)}
            </span>
          </div>
        </div>
      </div>

      {/* Single-Row Bid Bar */}
      <form
        onSubmit={handleFormSubmit}
        className="rh-surface rounded-xl p-4 sm:p-5 space-y-3"
      >
        {selectableRestaurantIds && biddableRestaurants.length === 0 ? (
          <p className="text-xs font-medium text-amber-700 dark:text-amber-300">
            Your restaurant can place bids once it has been approved.
          </p>
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-end gap-3">
            <div className="flex-1 min-w-0">
              <label className="block text-xs font-medium rh-text-muted mb-1">
                Restaurant
              </label>
              <select
                value={selectedRestId}
                onChange={e => setSelectedRestId(e.target.value)}
                className="w-full rh-surface-muted rounded-lg px-3 py-2 text-sm font-medium outline-none focus:border-[#7c3aed]"
              >
                {biddableRestaurants.map(r => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:w-48">
              <label className="block text-xs font-medium rh-text-muted mb-1">
                Bid Amount (min ${minNextBid.toFixed(2)})
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  step="0.01"
                  min={minNextBid}
                  value={bidAmount}
                  onChange={e => setBidAmount(e.target.value)}
                  className="w-full rh-surface-muted rounded-lg px-3 py-2 text-sm font-medium tabular-nums outline-none focus:border-[#7c3aed]"
                  required
                />
                <button
                  type="button"
                  onClick={() => {
                    const current = Number(bidAmount || minNextBid);
                    const raise = Math.max(minIncrement, Math.ceil(current * 5) / 100);
                    setBidAmount((Math.round((current + raise) * 100) / 100).toFixed(2));
                  }}
                  className="px-2.5 py-2 rounded-lg rh-surface-muted text-xs font-semibold hover:border-[#7c3aed] shrink-0"
                  title="Increase bid by 5%"
                >
                  +5%
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={Boolean(submittingId) || !selectedRestId}
              className="rh-btn-primary px-6 py-2.5 rounded-lg text-sm font-semibold shrink-0 disabled:opacity-50"
            >
              {submittingId ? 'Placing...' : 'Place Bid'}
            </button>
          </div>
        )}

        {feedback && (
          <p
            className={`text-xs font-medium ${
              feedback.type === 'ok'
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            {feedback.text}
          </p>
        )}
      </form>

      {/* Clean Scannable Ranking Table */}
      <div className="rh-surface rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-[#e4e1ee] dark:border-[#322b47] text-xs font-semibold rh-text-muted bg-[#faf9fe] dark:bg-[#181524]">
                <th className="py-3 px-4 w-20">Rank</th>
                <th className="py-3 px-4">Restaurant</th>
                <th className="py-3 px-4">City</th>
                <th className="py-3 px-4 text-right">Current Bid</th>
                <th className="py-3 px-4 text-right w-40">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4e1ee] dark:divide-[#322b47]">
              {rankedRows.map((rest, idx) => {
                const rank = idx + 1;
                const canBidForRow =
                  !selectableRestaurantIds || selectableRestaurantIds.includes(rest.id);
                const isLeading = rank === 1 && rest.activeBid > 0;

                return (
                  <tr
                    key={rest.id}
                    className="hover:bg-[#faf9fe] dark:hover:bg-[#241f35] transition-colors"
                  >
                    <td className="py-3.5 px-4 font-bold tabular-nums text-[#7c3aed] dark:text-[#a78bfa]">
                      #{rank}
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          onClick={() => onSelectRestaurant(rest.id)}
                          className="font-semibold hover:text-[#7c3aed] dark:hover:text-[#a78bfa] text-left"
                        >
                          {rest.name}
                        </button>
                        {selectableRestaurantIds && canBidForRow && (
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-[#f5f3ff] dark:bg-[#7c3aed]/20 text-[#7c3aed] dark:text-[#a78bfa]">
                            Your Restaurant
                          </span>
                        )}
                      </div>
                      <span className="block text-xs rh-text-muted">{rest.cuisine}</span>
                    </td>
                    <td className="py-3.5 px-4 rh-text-muted">{rest.city}</td>
                    <td className="py-3.5 px-4 text-right tabular-nums font-semibold">
                      {rest.activeBid > 0 ? (
                        `$${Number(rest.activeBid).toFixed(2)}`
                      ) : (
                        <span className="font-normal rh-text-muted">No active bid</span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-right">
                      {canBidForRow ? (
                        isLeading ? (
                          <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                            Leading
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(submittingId)}
                            onClick={() => submitBid(rest.id, minNextBid)}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-[#7c3aed]/40 text-[#7c3aed] dark:text-[#a78bfa] hover:bg-[#f5f3ff] dark:hover:bg-[#7c3aed]/20 tabular-nums disabled:opacity-50"
                          >
                            {submittingId === rest.id ? 'Bidding...' : `Bid $${minNextBid.toFixed(2)}`}
                          </button>
                        )
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
