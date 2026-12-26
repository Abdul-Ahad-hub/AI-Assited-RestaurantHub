import React from 'react';
import { NavTabId } from './HeaderBar';

interface WhyRestaurantHubViewProps {
  onSelectTab: (tab: NavTabId) => void;
  onOpenAuth: () => void;
}

export const WhyRestaurantHubView: React.FC<WhyRestaurantHubViewProps> = ({
  onSelectTab,
  onOpenAuth
}) => {
  const pillars = [
    {
      icon: 'fa-tag',
      badge: 'Save Up to 30%',
      title: 'Up to 30% More Affordable Food',
      description:
        'Traditional delivery apps charge restaurants up to 30% commission per order, pushing menu prices higher for everyone. Restaurant Hub charges zero order commission so diners pay honest prices and kitchens keep 100% of every sale.'
    },
    {
      icon: 'fa-gavel',
      badge: 'Transparent Placement',
      title: 'Fair Placement Bidding',
      description:
        'Instead of hidden ad fees, restaurants choose their own budget in a straightforward placement ranking that starts at a few cents. Small kitchens can compete fairly and control exactly what they spend.'
    },
    {
      icon: 'fa-microphone',
      badge: 'Voice & Chat AI',
      title: 'Smooth Voice & Chat Assistance',
      description:
        'Customers can talk naturally to our AI Agent to find affordable dishes, fill forms by voice, and track orders in real time. Restaurants turn plain descriptions into published menus in seconds.'
    }
  ];

  return (
    <div className="rh-container py-10 space-y-10 pb-20">
      {/* Hero Banner */}
      <div className="rh-hero-gradient rounded-3xl p-8 sm:p-12 text-white space-y-4">
        <span className="inline-block bg-white/20 px-3.5 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider">
          Why Restaurant Hub
        </span>
        <h1 className="text-3xl sm:text-4xl font-extrabold leading-tight max-w-3xl">
          Making Food Up to 30% More Affordable for Diners and Fair for Every Kitchen
        </h1>
        <p className="text-sm sm:text-base text-white/90 max-w-2xl leading-relaxed">
          We removed heavy per order commissions and replaced them with transparent placement bidding and direct voice and chat AI assistance.
        </p>
        <div className="pt-2 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={() => onSelectTab('food')}
            className="bg-white text-[#7c3aed] px-5 py-3 rounded-xl text-xs sm:text-sm font-extrabold shadow-md hover:opacity-95"
          >
            Browse Affordable Food
          </button>
          <button
            type="button"
            onClick={onOpenAuth}
            className="bg-black/25 hover:bg-black/35 text-white border border-white/30 px-5 py-3 rounded-xl text-xs sm:text-sm font-extrabold"
          >
            Partner Your Restaurant
          </button>
        </div>
      </div>

      {/* 3 Core Pillars */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {pillars.map(p => (
          <div key={p.title} className="rh-card p-6 sm:p-7 flex flex-col justify-between space-y-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="w-12 h-12 rounded-2xl bg-[#f5f3ff] dark:bg-[#7c3aed]/20 text-[#7c3aed] dark:text-[#a78bfa] flex items-center justify-center text-xl">
                  <i className={`fas ${p.icon}`}></i>
                </div>
                <span className="text-[11px] font-extrabold uppercase tracking-wider bg-[#f5f3ff] dark:bg-[#7c3aed]/20 text-[#7c3aed] dark:text-[#a78bfa] px-3 py-1 rounded-full">
                  {p.badge}
                </span>
              </div>
              <h2 className="text-lg font-extrabold">{p.title}</h2>
              <p className="text-xs sm:text-sm rh-text-muted leading-relaxed">{p.description}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Comparison Table */}
      <div className="rh-surface rounded-3xl p-6 sm:p-8 space-y-5">
        <div>
          <h3 className="text-xl font-extrabold">How Restaurant Hub Compares</h3>
          <p className="text-xs rh-text-muted mt-1">
            Lower meal prices for customers and full revenue control for restaurants
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs sm:text-sm">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 rh-text-muted uppercase text-[11px]">
                <th className="py-3.5 px-4">Feature</th>
                <th className="py-3.5 px-4 text-[#7c3aed] dark:text-[#a78bfa] font-extrabold">
                  Restaurant Hub
                </th>
                <th className="py-3.5 px-4">Traditional Delivery Apps</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-800">
              <tr>
                <td className="py-3.5 px-4 font-bold">Food Affordability</td>
                <td className="py-3.5 px-4 font-extrabold text-emerald-600 dark:text-emerald-400">
                  Up to 30% lower menu prices
                </td>
                <td className="py-3.5 px-4 rh-text-muted">Marked up to cover commissions</td>
              </tr>
              <tr>
                <td className="py-3.5 px-4 font-bold">Order Commission</td>
                <td className="py-3.5 px-4 font-extrabold text-emerald-600 dark:text-emerald-400">
                  0% commission on food orders
                </td>
                <td className="py-3.5 px-4 rh-text-muted">25% to 35% per order</td>
              </tr>
              <tr>
                <td className="py-3.5 px-4 font-bold">Placement Ranking</td>
                <td className="py-3.5 px-4 font-extrabold text-[#7c3aed] dark:text-[#a78bfa]">
                  Transparent bidding starting from cents
                </td>
                <td className="py-3.5 px-4 rh-text-muted">Hidden ad fees &amp; opaque algorithms</td>
              </tr>
              <tr>
                <td className="py-3.5 px-4 font-bold">AI Voice &amp; Chat</td>
                <td className="py-3.5 px-4 font-extrabold text-emerald-600 dark:text-emerald-400">
                  Direct voice agent and menu builder
                </td>
                <td className="py-3.5 px-4 rh-text-muted">Manual browsing only</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
