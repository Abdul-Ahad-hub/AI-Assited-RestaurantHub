import React from 'react';
import { NavTabId } from './HeaderBar';

interface HeroSectionProps {
  omniInput: string;
  onChangeOmniInput: (val: string) => void;
  onSubmitSearch: (e: React.FormEvent) => void;
  onSelectTab?: (tab: NavTabId) => void;
  onStartVoiceAi: () => void;
}

export const HeroSection: React.FC<HeroSectionProps> = ({
  omniInput,
  onChangeOmniInput,
  onSubmitSearch,
  onStartVoiceAi
}) => {
  return (
    <section className="rh-hero-gradient rh-hero-section">
      <div className="rh-container text-center space-y-6">
        <div className="space-y-3 max-w-3xl mx-auto">
          <h1 className="text-4xl sm:text-5xl md:text-6xl font-extrabold tracking-tight leading-tight">
            Everything is here
          </h1>
          <p className="text-white/90 text-sm sm:text-base md:text-lg max-w-2xl mx-auto font-medium leading-relaxed">
            The best and the most affordable food near you
          </p>
        </div>

        {/* Dedicated Search Bar */}
        <form onSubmit={onSubmitSearch} className="rh-search-bar">
          <i className="fas fa-search text-[#7c3aed] dark:text-[#a78bfa] text-base shrink-0"></i>
          <input
            type="text"
            value={omniInput}
            onChange={e => onChangeOmniInput(e.target.value)}
            placeholder="Search restaurants, cuisines, or affordable dishes..."
            className="flex-1 bg-transparent text-sm sm:text-base font-semibold text-[#1e1b2e] dark:text-[#f3f0ff] placeholder-[#645f77] dark:placeholder-[#a39bb8] outline-none py-2.5"
          />
          <button
            type="submit"
            className="rh-btn-primary px-6 py-3 rounded-full text-xs sm:text-sm font-extrabold shrink-0"
          >
            Search
          </button>
        </form>

        {/* Circular Mic CTA Directly Below Search Bar */}
        <div className="pt-2 flex flex-col items-center gap-2.5">
          <button
            type="button"
            onClick={onStartVoiceAi}
            aria-label="Talk to your agent"
            title="Talk to your agent"
            className="w-16 h-16 rounded-full bg-white text-[#7c3aed] shadow-xl flex items-center justify-center hover:scale-105 active:scale-95 transition-transform"
          >
            <i className="fas fa-microphone text-2xl"></i>
          </button>
          <span className="text-xs sm:text-sm font-bold text-white/95 tracking-wide">
            Talk to your agent
          </span>
        </div>
      </div>
    </section>
  );
};
