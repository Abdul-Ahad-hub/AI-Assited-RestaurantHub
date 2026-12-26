import crypto from 'node:crypto';
import { Type } from '@google/genai';
import { getDb } from './db';
import { generateWithFreeModelFailover } from '../services/geminiModelRouter';

function getGeminiApiKey(): string {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
  if (!apiKey || apiKey === 'PLACEHOLDER_API_KEY') {
    return '';
  }
  return apiKey;
}

export interface StructuredMenuDraftItem {
  tempId: string;
  categoryName: string;
  name: string;
  description: string;
  price: number;
  variations: { name: string; priceDelta: number }[];
  addons: { name: string; price: number }[];
  missingDetails: string[];
}

export async function generateMenuDraftFromPrompt(
  prompt: string,
  restaurantName: string,
  defaultCuisine: string,
  userId: string,
  restaurantId: string,
  options?: { skipDbLog?: boolean }
): Promise<{
  summary: string;
  categoriesDetected: string[];
  items: StructuredMenuDraftItem[];
  source: 'gemini' | 'smart_parser';
  modelUsed: string;
}> {
  const apiKey = getGeminiApiKey();
  let items: StructuredMenuDraftItem[] = [];
  let summary = '';
  let source: 'gemini' | 'smart_parser' = 'smart_parser';
  let modelUsed = 'smart_parser';

  if (apiKey) {
    try {
      const { text: responseText, modelUsed: usedModel } = await generateWithFreeModelFailover(apiKey, {
        requireJsonSchema: true,
        contents: `You are the Restaurant Hub AI Menu Architect for "${restaurantName}" (${defaultCuisine}).
Extract a structured menu draft from the restaurant owner's input below.
Owner input:
"""
${prompt}
"""

Rules:
1. Identify category names (e.g. "Biryani", "Appetizers", "Burgers", "Drinks", "Main Course").
2. Extract each food item's exact name and numeric price.
3. If the owner did not provide a description, write a concise, appetizing 1-sentence culinary description matching the item name and ${defaultCuisine} cuisine.
4. Suggest 1-2 sensible variations (e.g., Regular, Large, Spicy) if relevant, and flag any missing details (e.g., "Generated description, please review", "Check portion size").`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    categoryName: { type: Type.STRING },
                    name: { type: Type.STRING },
                    description: { type: Type.STRING },
                    price: { type: Type.NUMBER },
                    variations: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          name: { type: Type.STRING },
                          priceDelta: { type: Type.NUMBER }
                        },
                        required: ['name', 'priceDelta']
                      }
                    },
                    addons: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          name: { type: Type.STRING },
                          price: { type: Type.NUMBER }
                        },
                        required: ['name', 'price']
                      }
                    },
                    missingDetails: {
                      type: Type.ARRAY,
                      items: { type: Type.STRING }
                    }
                  },
                  required: ['categoryName', 'name', 'description', 'price', 'variations', 'addons', 'missingDetails']
                }
              }
            },
            required: ['summary', 'items']
          }
        }
      });

      if (responseText) {
        const parsed = JSON.parse(responseText);
        if (Array.isArray(parsed.items) && parsed.items.length > 0) {
          items = parsed.items.map((it: any, idx: number) => ({
            tempId: `draft_${Date.now()}_${idx}`,
            categoryName: String(it.categoryName || 'Main Course').trim(),
            name: String(it.name || 'Menu Item').trim(),
            description: String(it.description || '').trim(),
            price: Math.max(0, Number(it.price) || 0),
            variations: Array.isArray(it.variations) ? it.variations : [],
            addons: Array.isArray(it.addons) ? it.addons : [],
            missingDetails: Array.isArray(it.missingDetails) ? it.missingDetails : []
          }));
          summary = parsed.summary || `Extracted ${items.length} menu items across ${new Set(items.map(i => i.categoryName)).size} categories.`;
          source = 'gemini';
          modelUsed = usedModel;
        }
      }
    } catch (err) {
      console.warn('Gemini menu draft failover exhausted, using smart parser:', err);
    }
  }

  // Deterministic NLP fallback parser so menu drafting ALWAYS works even offline or without API quota
  if (items.length === 0) {
    items = fallbackParseMenuDraft(prompt, defaultCuisine);
    summary = `Extracted ${items.length} structured menu item(s). Review descriptions, variations, and prices below before publishing.`;
  }

  const categoriesDetected = Array.from(new Set(items.map(i => i.categoryName)));

  if (!options?.skipDbLog) {
    const db = getDb();
    db.prepare(`
      INSERT INTO ai_logs (id, user_id, restaurant_id, mode, prompt, tools_called_json, response_summary, created_at)
      VALUES (?, ?, ?, 'menu_draft', ?, ?, ?, ?)
    `).run(
      `ail_${crypto.randomUUID().slice(0, 12)}`,
      userId,
      restaurantId,
      prompt,
      JSON.stringify(['extractStructuredMenuDraft']),
      summary,
      new Date().toISOString()
    );
  }

  return { summary, categoriesDetected, items, source, modelUsed };
}

function fallbackParseMenuDraft(prompt: string, defaultCuisine: string): StructuredMenuDraftItem[] {
  const results: StructuredMenuDraftItem[] = [];
  let currentCategory = 'Main Course';

  // Detect category mention such as "Add a biryani section" or "Category: Burgers"
  const sectionMatch = prompt.match(/(?:add\s+(?:a|an)\s+|category\s*:\s*|section\s*:\s*)([a-zA-Z0-9 &'-]+?)(?:\s+section|\s+category|[.:\n]|$)/i);
  if (sectionMatch && sectionMatch[1]) {
    const rawCat = sectionMatch[1].trim();
    currentCategory = rawCat.charAt(0).toUpperCase() + rawCat.slice(1);
  }

  // Split by sentences, commas, or newlines
  const segments = prompt
    .replace(/\band\b/gi, ',')
    .split(/[,\n;.]+/)
    .map(s => s.trim())
    .filter(Boolean);

  segments.forEach((seg, idx) => {
    const catHeader = seg.match(/^(?:add\s+(?:a|an)\s+)?([a-zA-Z &]+?)\s+(?:section|category)$/i);
    if (catHeader) {
      const c = catHeader[1].trim();
      currentCategory = c.charAt(0).toUpperCase() + c.slice(1);
      return;
    }

    // Match patterns like "Chicken biryani costs 450" or "Beef Burger - $12.99" or "Special Biryani: 700"
    const priceMatch = seg.match(/^(.*?)(?:\s+(?:costs|is|for|at|price)\s+|\s*[-:]\s*|\s+)\$?\s*(\d+(?:\.\d{1,2})?)\s*(?:pkr|rs|usd|\$)?$/i);
    if (priceMatch) {
      let rawName = priceMatch[1]
        .replace(/^(?:add|include|create)\s+/i, '')
        .trim();
      const price = parseFloat(priceMatch[2]);
      if (rawName && !isNaN(price)) {
        const formattedName = rawName
          .split(/\s+/)
          .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(' ');

        const missing: string[] = ['Description auto-generated — please verify', 'No food photo uploaded yet'];
        if (price > 100) {
          missing.push('High numeric price detected (check currency unit)');
        }

        results.push({
          tempId: `draft_${Date.now()}_${idx}`,
          categoryName: currentCategory,
          name: formattedName,
          description: `Freshly prepared ${formattedName.toLowerCase()} crafted with signature ${defaultCuisine || 'house'} spices and herbs.`,
          price,
          variations: [
            { name: 'Regular Portion', priceDelta: 0 },
            { name: 'Large Portion', priceDelta: Math.round(price * 0.35 * 100) / 100 }
          ],
          addons: [
            { name: 'Signature Dip / Raita', price: 1.5 }
          ],
          missingDetails: missing
        });
      }
    }
  });

  return results;
}

export interface AiDemoContext {
  restaurants?: any[];
  foods?: any[];
  restaurantSnapshot?: {
    name: string;
    rating_avg: number;
    review_count: number;
    profile_views: number;
    menu_views: number;
    totalOrders: number;
    totalRevenue: number;
    foods: any[];
    reviews: any[];
  };
  skipDbLog?: boolean;
}

export async function runCustomerDiscoveryAI(params: {
  query: string;
  city?: string;
  userId?: string | null;
  demoContext?: AiDemoContext;
}) {
  const q = params.query.trim();
  const lower = q.toLowerCase();

  let allRestaurants: any[];
  let allFoods: any[];

  if (params.demoContext?.restaurants && params.demoContext?.foods) {
    allRestaurants = params.demoContext.restaurants;
    allFoods = params.demoContext.foods;
  } else {
    const db = getDb();
    allRestaurants = db.prepare(`
      SELECT r.*,
        (SELECT MAX(b.amount) FROM bids b JOIN ranking_campaigns c ON c.id = b.campaign_id WHERE b.restaurant_id = r.id AND c.status = 'active' AND b.status IN ('leading', 'active_runner_up')) as active_bid_amount
      FROM restaurants r
      WHERE r.approval_status = 'approved'
      ORDER BY r.rating_avg DESC, r.review_count DESC
    `).all() as any[];

    allFoods = db.prepare(`
      SELECT f.*, r.name as restaurant_name, r.slug as restaurant_slug, r.city as restaurant_city, r.rating_avg as restaurant_rating, r.delivery_time_min, r.delivery_time_max
      FROM food_items f
      JOIN restaurants r ON r.id = f.restaurant_id
      WHERE r.approval_status = 'approved' AND f.is_available = 1
      ORDER BY f.order_count DESC
    `).all() as any[];
  }

  // Filter based on intent in query
  let matchedRestaurants = [...allRestaurants];
  let matchedFoods = [...allFoods];

  if (params.city && params.city !== 'All') {
    const cityFiltered = matchedRestaurants.filter(r => r.city.toLowerCase() === params.city!.toLowerCase());
    if (cityFiltered.length > 0) matchedRestaurants = cityFiltered;
  }

  // Keyword matching
  const stopWords = new Set(['find', 'the', 'best', 'nearby', 'show', 'me', 'where', 'can', 'i', 'get', 'good', 'restaurants', 'restaurant', 'suitable', 'for', 'recommend', 'somewhere', 'which', 'have', 'with', 'in', 'a', 'an', 'to', 'eat', 'food', 'place', 'places']);
  const keywords = lower
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !stopWords.has(w));

  const isAffordableQuery = lower.includes('affordable') || lower.includes('cheap') || lower.includes('budget') || lower.includes('under');
  const isFamilyQuery = lower.includes('family') || lower.includes('families') || lower.includes('dinner') || lower.includes('group');
  const isTopRatedQuery = lower.includes('best') || lower.includes('top') || lower.includes('rating') || lower.includes('rated');

  if (isAffordableQuery) {
    matchedRestaurants = matchedRestaurants.filter(r => r.price_range === '$' || r.price_range === '$$');
    matchedFoods = matchedFoods.filter(f => (f.discounted_price || f.price) <= 15);
  }

  if (isFamilyQuery) {
    matchedRestaurants = matchedRestaurants.filter(r => {
      try {
        const s = JSON.parse(r.services_json || '{}');
        return Boolean(s.familySeating || s.dineIn);
      } catch {
        return true;
      }
    });
  }

  if (keywords.length > 0) {
    const kwFoods = matchedFoods.filter(f => {
      const hay = `${f.name} ${f.description} ${f.cuisine} ${f.tags_json} ${f.restaurant_name}`.toLowerCase();
      return keywords.some(k => hay.includes(k) || (k.endsWith('s') && hay.includes(k.slice(0, -1))));
    });

    const kwRests = matchedRestaurants.filter(r => {
      const hay = `${r.name} ${r.description} ${r.cuisine} ${r.secondary_cuisines} ${r.city} ${r.area}`.toLowerCase();
      const hasFood = kwFoods.some(f => f.restaurant_id === r.id);
      return hasFood || keywords.some(k => hay.includes(k) || (k.endsWith('s') && hay.includes(k.slice(0, -1))));
    });

    if (kwRests.length > 0) matchedRestaurants = kwRests;
    if (kwFoods.length > 0) matchedFoods = kwFoods;
  }

  if (isTopRatedQuery) {
    matchedRestaurants.sort((a, b) => Number(b.rating_avg) - Number(a.rating_avg));
  }

  const topRestaurants = matchedRestaurants.slice(0, 4).map(r => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    cuisine: r.cuisine,
    price_range: r.price_range,
    city: r.city,
    area: r.area,
    rating_avg: r.rating_avg,
    review_count: r.review_count,
    delivery_time_min: r.delivery_time_min,
    delivery_time_max: r.delivery_time_max,
    delivery_fee: r.delivery_fee,
    cover_url: r.cover_url,
    logo_url: r.logo_url,
    is_sponsored: Boolean(r.active_bid_amount)
  }));

  const topFoods = matchedFoods.slice(0, 6).map(f => ({
    id: f.id,
    restaurant_id: f.restaurant_id,
    restaurant_name: f.restaurant_name,
    name: f.name,
    description: f.description,
    price: f.price,
    discounted_price: f.discounted_price,
    image_url: f.image_url,
    cuisine: f.cuisine,
    restaurant_rating: f.restaurant_rating
  }));

  let aiAnswer = '';
  let modelUsed = 'fallback';
  const apiKey = getGeminiApiKey();
  if (apiKey) {
    try {
      const resp = await generateWithFreeModelFailover(apiKey, {
        contents: `You are the Restaurant Hub AI Discovery Concierge.
A customer asked: "${q}" (City filter: ${params.city || 'All'}).
Here are the verified database results retrieved from Restaurant Hub:
Restaurants: ${JSON.stringify(topRestaurants.map(r => ({ name: r.name, cuisine: r.cuisine, price: r.price_range, rating: r.rating_avg, area: r.area, city: r.city })))}
Dishes: ${JSON.stringify(topFoods.map(f => ({ dish: f.name, restaurant: f.restaurant_name, price: f.discounted_price || f.price })))}

Write a warm, helpful, concise 2-3 sentence recommendation referencing ONLY the real restaurants and prices above. Never invent restaurants or prices.`
      });
      aiAnswer = resp.text || '';
      modelUsed = resp.modelUsed;
    } catch {
      // Fallback below
    }
  }

  if (!aiAnswer) {
    if (topRestaurants.length > 0) {
      const rNames = topRestaurants.map(r => `${r.name} (${r.rating_avg}★, ${r.price_range} in ${r.area})`).join(', ');
      const fNames = topFoods.slice(0, 3).map(f => `${f.name} at ${f.restaurant_name} ($${(f.discounted_price || f.price).toFixed(2)})`).join('; ');
      aiAnswer = `Based on verified Restaurant Hub data, I recommend checking out ${rNames}.${fNames ? ` Popular matching dishes include ${fNames}.` : ''}`;
    } else {
      aiAnswer = `I couldn't find an exact match for "${q}", so I've highlighted our highest-rated verified restaurants below.`;
    }
  }

  if (!params.demoContext?.skipDbLog) {
    const db = getDb();
    db.prepare(`
      INSERT INTO ai_logs (id, user_id, restaurant_id, mode, prompt, tools_called_json, response_summary, created_at)
      VALUES (?, ?, NULL, 'customer_discovery', ?, ?, ?, ?)
    `).run(
      `ail_${crypto.randomUUID().slice(0, 12)}`,
      params.userId || null,
      q,
      JSON.stringify(['searchRestaurants', 'searchFoodItems']),
      aiAnswer.slice(0, 240),
      new Date().toISOString()
    );
  }

  return {
    answer: aiAnswer,
    restaurants: topRestaurants,
    foods: topFoods,
    modelUsed
  };
}

export async function runRestaurantOwnerAssistant(params: {
  restaurantId: string;
  userId: string;
  prompt: string;
  demoContext?: AiDemoContext;
}) {
  let restaurant: any;
  let foods: any[];
  let reviews: any[];
  let totalOrders = 0;
  let totalRevenue = 0;

  if (params.demoContext?.restaurantSnapshot) {
    const snap = params.demoContext.restaurantSnapshot;
    restaurant = snap;
    foods = snap.foods;
    reviews = snap.reviews;
    totalOrders = snap.totalOrders;
    totalRevenue = snap.totalRevenue;
  } else {
    const db = getDb();
    restaurant = db.prepare(`SELECT * FROM restaurants WHERE id = ?`).get(params.restaurantId) as any;
    if (!restaurant) {
      throw new Error('Restaurant not found');
    }

    foods = db.prepare(`SELECT name, price, discounted_price, order_count, is_available FROM food_items WHERE restaurant_id = ? ORDER BY order_count DESC`).all(params.restaurantId) as any[];
    reviews = db.prepare(`SELECT rating, comment, customer_name, owner_reply FROM reviews WHERE restaurant_id = ? AND status = 'published' ORDER BY created_at DESC LIMIT 10`).all(params.restaurantId) as any[];
    const orderStats = db.prepare(`
      SELECT COUNT(*) as total_orders, COALESCE(SUM(total), 0) as total_revenue
      FROM orders
      WHERE restaurant_id = ? AND status != 'Cancelled'
    `).get(params.restaurantId) as any;
    totalOrders = orderStats?.total_orders || 0;
    totalRevenue = Number(orderStats?.total_revenue || 0);
  }

  const contextSnapshot = {
    name: restaurant.name,
    rating: restaurant.rating_avg,
    reviewCount: restaurant.review_count,
    profileViews: restaurant.profile_views,
    menuViews: restaurant.menu_views,
    totalOrders,
    totalRevenue: Number(totalRevenue || 0).toFixed(2),
    topDishes: foods.slice(0, 5),
    recentReviews: reviews.slice(0, 5)
  };

  let reply = '';
  let modelUsed = 'fallback';
  const apiKey = getGeminiApiKey();
  if (apiKey) {
    try {
      const resp = await generateWithFreeModelFailover(apiKey, {
        contents: `You are the Restaurant Hub Business Operations AI Assistant for "${restaurant.name}".
Here is the restaurant's live verified database performance snapshot:
${JSON.stringify(contextSnapshot, null, 2)}

Owner question/request: "${params.prompt}"

Provide actionable, data-backed advice based strictly on their real metrics, menu items, and reviews above. Format clearly with bullet points where helpful.`
      });
      reply = resp.text || '';
      modelUsed = resp.modelUsed;
    } catch {
      // Fallback below
    }
  }

  if (!reply) {
    const topDish = foods[0];
    reply = `Here is your live operational summary for **${restaurant.name}**:\n` +
      `• **Performance**: ${contextSnapshot.profileViews} profile views, ${contextSnapshot.menuViews} menu views, and ${contextSnapshot.totalOrders} orders generating **$${contextSnapshot.totalRevenue}** in tracked revenue.\n` +
      `• **Top Dish**: ${topDish ? `${topDish.name} ($${topDish.price.toFixed(2)}) with ${topDish.order_count} orders.` : 'Add menu items to start tracking top sellers.'}\n` +
      `• **Customer Sentiment**: ${restaurant.rating_avg}★ average across ${restaurant.review_count} published reviews.\n` +
      `• **Recommended Action**: Consider running a 15% promotional offer on mid-week dinner combos or using the AI Menu Architect tab to expand high-margin add-ons and drinks.`;
  }

  if (!params.demoContext?.skipDbLog) {
    const db = getDb();
    db.prepare(`
      INSERT INTO ai_logs (id, user_id, restaurant_id, mode, prompt, tools_called_json, response_summary, created_at)
      VALUES (?, ?, ?, 'restaurant_assistant', ?, ?, ?, ?)
    `).run(
      `ail_${crypto.randomUUID().slice(0, 12)}`,
      params.userId,
      params.restaurantId,
      params.prompt,
      JSON.stringify(['getRestaurantAnalytics', 'analyzeReviews']),
      reply.slice(0, 240),
      new Date().toISOString()
    );
  }

  return { reply, snapshot: contextSnapshot, modelUsed };
}

function stripMarkdownForSpeech(s: string): string {
  return String(s || '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[•\-]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10
};

function extractQuantityBeforeDish(lowerText: string, dishIndex: number): number {
  const before = lowerText.slice(Math.max(0, dishIndex - 18), dishIndex).trim();
  const numMatch = before.match(/(?:^|\s)(\d{1,2})\s*(?:x|orders?|plates?|pieces?|portions?|of)?\s*$/i);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (n >= 1 && n <= 20) return n;
  }
  const wordMatch = before.match(/(?:^|\s)(one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s*(?:orders?|plates?|pieces?|portions?|of)?\s*$/i);
  if (wordMatch) {
    return NUMBER_WORDS[wordMatch[1].toLowerCase()] || 1;
  }
  return 1;
}

function isPureGreetingOrSmallTalk(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned) return false;
  return /^(hi|hello|hey|assalam(?:\s*o\s*alaikum)?|salam|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|who\s+are\s+you|help|what\s+can\s+you\s+do|thank(?:s|\s+you)|ok|okay|cool|great|bye|goodbye)[!.?,\s]*$/i.test(
    cleaned
  );
}

function buildDeterministicGreetingReply(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes('thank')) {
    return "You're welcome! Let me know if you want to explore restaurants or place another order.";
  }
  if (lower.includes('bye') || lower.includes('goodbye')) {
    return 'Goodbye! Tap the microphone anytime you are ready to order.';
  }
  if (lower.includes('help') || lower.includes('what can you do') || lower.includes('who are you')) {
    return 'I can help you discover restaurants, check popular dishes, or place a food order by voice. Just tell me what you are craving or say order followed by the dish name.';
  }
  if (lower.includes('how are you')) {
    return 'Doing great and ready to help you order! What are you in the mood to eat?';
  }
  return 'Hi! I am your Restaurant Hub voice assistant. Tell me what you feel like eating, or say order followed by a dish name to place an order.';
}

export async function processVoiceCommandAI(params: {
  transcript: string;
  audioBase64?: string;
  audioMimeType?: string;
  formType?: 'checkout' | 'profile' | 'register' | null;
  city?: string;
  restaurantId?: string;
  userId?: string | null;
  history?: { role: string; text: string }[];
  userAddress?: string;
  userPhone?: string;
  userRole?: 'customer' | 'restaurant_owner' | 'admin';
  demoContext?: AiDemoContext;
}): Promise<{
  action: 'form_fill' | 'order' | 'search' | 'reply';
  transcript?: string;
  spokenReply: string;
  modelUsed?: string;
  fields?: Record<string, string>;
  orderData?: {
    restaurantId: string;
    restaurantName: string;
    items: { foodItemId?: string; name: string; quantity: number; price: number }[];
    address: string;
    phone: string;
  };
  searchData?: {
    answer: string;
    restaurants: any[];
    foods: any[];
    modelUsed?: string;
  };
}> {
  let text = (params.transcript || '').trim();
  const apiKey = getGeminiApiKey();

  // 0. Audio transcription path when recorded audio is submitted directly
  if (!text && params.audioBase64) {
    if (!apiKey) {
      return {
        action: 'reply',
        transcript: '',
        spokenReply:
          'I could not transcribe recorded audio right now because the AI API key needs to be updated. Please type your request below or use Chrome or Edge live voice.',
        modelUsed: 'fallback'
      };
    }

    try {
      const resp = await generateWithFreeModelFailover(apiKey, {
        perModelTimeoutMs: 4500,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: 'Transcribe the spoken audio accurately into plain English text only. Do not add commentary or quotes. If silent or unintelligible, return empty string.'
              },
              {
                inlineData: {
                  mimeType: params.audioMimeType || 'audio/webm',
                  data: params.audioBase64
                }
              }
            ]
          }
        ]
      });
      text = (resp.text || '').replace(/^["']|["']$/g, '').trim();
      if (!text) {
        return {
          action: 'reply',
          transcript: '',
          spokenReply: 'I did not catch any speech. Please tap the mic and speak clearly.',
          modelUsed: resp.modelUsed
        };
      }
    } catch (err) {
      console.warn('Gemini audio transcription failed:', err);
      return {
        action: 'reply',
        transcript: '',
        spokenReply:
          'I could not transcribe recorded audio right now because the AI API key needs to be updated. Please type your request below or use Chrome or Edge live voice.',
        modelUsed: 'fallback'
      };
    }
  }

  if (!text) {
    return {
      action: 'reply',
      transcript: '',
      spokenReply: 'I did not catch any speech. Please tap the mic and speak clearly.',
      modelUsed: 'fallback'
    };
  }

  // 1. If opened from a form ("AI Fill with Voice"), extract form fields
  if (params.formType) {
    let extractedFields: Record<string, string> = {};
    let spokenReply = 'I have filled in the form fields from your voice input.';
    let modelUsed = 'fallback';

    if (apiKey) {
      try {
        const resp = await generateWithFreeModelFailover(apiKey, {
          perModelTimeoutMs: 4500,
          requireJsonSchema: true,
          contents: `Extract form fields from the user's spoken voice input for a "${params.formType}" form on Restaurant Hub.
User said: "${text}"

Possible fields to extract (only include fields mentioned or implied by the user):
- name (Full name of person)
- email (Email address)
- phone (Phone number)
- address (Street/house delivery address)
- city (Karachi, Lahore, or Islamabad)
- orderType ("delivery", "pickup", or "dine_in")
- offerCode (Promo/discount code in uppercase, e.g. AHAD20, SMASH4)
- notes (Special kitchen or rider instructions, spice level, etc.)
- restaurantName (Brand name of restaurant if registering a restaurant)
- cuisine (Cuisine type if registering a restaurant)
- area (Neighborhood/area e.g. DHA Phase 6, Gulberg)`,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                spokenReply: { type: Type.STRING },
                name: { type: Type.STRING },
                email: { type: Type.STRING },
                phone: { type: Type.STRING },
                address: { type: Type.STRING },
                city: { type: Type.STRING },
                orderType: { type: Type.STRING },
                offerCode: { type: Type.STRING },
                notes: { type: Type.STRING },
                restaurantName: { type: Type.STRING },
                cuisine: { type: Type.STRING },
                area: { type: Type.STRING }
              },
              required: ['spokenReply']
            }
          }
        });

        if (resp.text) {
          modelUsed = resp.modelUsed;
          const parsed = JSON.parse(resp.text);
          spokenReply = stripMarkdownForSpeech(parsed.spokenReply || spokenReply);
          for (const key of [
            'name',
            'email',
            'phone',
            'address',
            'city',
            'orderType',
            'offerCode',
            'notes',
            'restaurantName',
            'cuisine',
            'area'
          ]) {
            if (parsed[key] && String(parsed[key]).trim()) {
              extractedFields[key] = String(parsed[key]).trim();
            }
          }
        }
      } catch (err) {
        console.warn('Gemini voice form fill fallback triggered:', err);
      }
    }

    // Deterministic regex supplement: fill any obvious fields Gemini omitted or if offline
    if (!extractedFields.phone) {
      const phoneMatch = text.match(/(?:\+?\d[\d\s-]{7,14}\d)/);
      if (phoneMatch) extractedFields.phone = phoneMatch[0].trim();
    }

    if (!extractedFields.email) {
      const emailMatch = text.match(/([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+\.[a-zA-Z]+)/);
      if (emailMatch) extractedFields.email = emailMatch[1].trim();
    }

    if (!extractedFields.city) {
      const cityMatch = text.match(/\b(Karachi|Lahore|Islamabad)\b/i);
      if (cityMatch) {
        extractedFields.city =
          cityMatch[1].charAt(0).toUpperCase() + cityMatch[1].slice(1).toLowerCase();
      }
    }

    if (!extractedFields.offerCode) {
      const codeMatch = text.match(/(?:promo\s+code|coupon\s+code|discount\s+code|code|promo|coupon)\s+(?:is\s+)?([A-Za-z0-9]{4,12})/i);
      if (codeMatch) extractedFields.offerCode = codeMatch[1].toUpperCase();
    }

    if (Object.keys(extractedFields).length === 0) {
      const nameMatch = text.match(/(?:my name is|name is|i am)\s+([A-Za-z ]+?)(?:,|\.|and|phone|address|email|$)/i);
      if (nameMatch) extractedFields.name = nameMatch[1].trim();

      const addrMatch = text.match(/(?:address is|deliver to|at|live at)\s+([^,.]+(?:,[^,.]+)?)/i);
      if (addrMatch) {
        extractedFields.address = addrMatch[1].trim();
      } else if (!extractedFields.phone && text.length > 6) {
        extractedFields.address = text;
      }

      const noteMatch = text.match(/(?:note|notes|instruction|make it|extra)\s+(.+)$/i);
      if (noteMatch) extractedFields.notes = noteMatch[0].trim();
    }

    return {
      action: 'form_fill',
      transcript: text,
      spokenReply,
      modelUsed,
      fields: extractedFields
    };
  }

  // 2. Greeting / small talk / help path (natural conversational reply)
  if (isPureGreetingOrSmallTalk(text)) {
    let spokenReply = buildDeterministicGreetingReply(text);
    let modelUsed = 'fallback';
    if (apiKey) {
      try {
        const resp = await generateWithFreeModelFailover(apiKey, {
          perModelTimeoutMs: 4500,
          contents: `You are the friendly Restaurant Hub voice concierge. Respond briefly in 1 or 2 natural spoken sentences (plain text, no markdown, no bullets) to: "${text}". Invite them to ask about restaurants or place a food order.`
        });
        if (resp.text) {
          spokenReply = stripMarkdownForSpeech(resp.text);
          modelUsed = resp.modelUsed;
        }
      } catch {}
    }
    return {
      action: 'reply',
      transcript: text,
      spokenReply,
      modelUsed
    };
  }

  // 3. Order intent detection & real DB food item matching
  const hasOrderIntent =
    /\b(order|buy|place an order|place order|get me|send me|deliver|i want|i would like|i'd like|bring me)\b/i.test(
      text
    );

  if (hasOrderIntent) {
    const lowerText = text.toLowerCase();
    const availableFoods = (
      params.demoContext?.foods
        ? params.demoContext.foods
        : getDb().prepare(`
            SELECT f.id, f.restaurant_id, f.name, f.price, f.discounted_price, r.name as restaurant_name
            FROM food_items f
            JOIN restaurants r ON r.id = f.restaurant_id
            WHERE r.approval_status = 'approved' AND f.is_available = 1
          `).all()
    ) as {
      id: string;
      restaurant_id: string;
      name: string;
      price: number;
      discounted_price: number | null;
      restaurant_name: string;
    }[];

    // Sort longest dish names first and prioritize active restaurantId
    const sortedFoods = [...availableFoods].sort((a, b) => {
      const aPri = a.restaurant_id === params.restaurantId ? 1 : 0;
      const bPri = b.restaurant_id === params.restaurantId ? 1 : 0;
      if (b.name.length !== a.name.length) return b.name.length - a.name.length;
      return bPri - aPri;
    });

    const matchedItems: {
      restaurantId: string;
      restaurantName: string;
      foodItemId: string;
      name: string;
      quantity: number;
      price: number;
      idx: number;
    }[] = [];

    const matchedSpans: { start: number; end: number }[] = [];
    for (const food of sortedFoods) {
      const dishLower = food.name.toLowerCase();
      const idx = lowerText.indexOf(dishLower);
      if (idx === -1) continue;
      const end = idx + dishLower.length;
      const overlaps = matchedSpans.some(s => !(end <= s.start || idx >= s.end));
      if (overlaps) continue;
      const alreadyAdded = matchedItems.some(m => m.name.toLowerCase() === dishLower);
      if (alreadyAdded) continue;

      matchedSpans.push({ start: idx, end });
      const quantity = extractQuantityBeforeDish(lowerText, idx);
      const unitPrice =
        food.discounted_price !== null && food.discounted_price !== undefined
          ? Number(food.discounted_price)
          : Number(food.price);
      matchedItems.push({
        restaurantId: food.restaurant_id,
        restaurantName: food.restaurant_name,
        foodItemId: food.id,
        name: food.name,
        quantity,
        price: unitPrice,
        idx
      });
    }

    if (matchedItems.length > 0) {
      // Group by restaurant (prefer params.restaurantId if present, else first matched item's restaurant)
      const targetRestId = matchedItems.some(m => m.restaurantId === params.restaurantId)
        ? params.restaurantId!
        : matchedItems[0].restaurantId;
      const orderItems = matchedItems.filter(m => m.restaurantId === targetRestId);
      const restaurantName = orderItems[0].restaurantName;

      const phoneMatch = text.match(/(?:\+?\d[\d\s-]{6,14}\d)/);
      const phone = (phoneMatch ? phoneMatch[0].trim() : params.userPhone || '').trim();

      const addrMatch = text.match(/(?:deliver to|address is|at|to)\s+([^,.]+(?:,[^,.]+)?)/i);
      let spokenAddress = addrMatch ? addrMatch[1].trim() : '';
      // Avoid mistaking "to order" or phone digits for an address
      if (spokenAddress && (/^(order|buy|eat|me|us)\b/i.test(spokenAddress) || spokenAddress.length < 5)) {
        spokenAddress = '';
      }
      const address = (spokenAddress || params.userAddress || '').trim();

      const summaryList = orderItems.map(i => `${i.quantity} ${i.name}`).join(' and ');

      if (address.length >= 5 && phone.length >= 6) {
        return {
          action: 'order',
          transcript: text,
          spokenReply: `Got it! Placing your order for ${summaryList} from ${restaurantName} right now.`,
          modelUsed: 'voice_order_matcher',
          orderData: {
            restaurantId: targetRestId,
            restaurantName,
            items: orderItems.map(i => ({
              foodItemId: i.foodItemId,
              name: i.name,
              quantity: i.quantity,
              price: i.price
            })),
            address,
            phone
          }
        };
      }

      const missingParts: string[] = [];
      if (address.length < 5) missingParts.push('your delivery address');
      if (phone.length < 6) missingParts.push('your phone number');

      return {
        action: 'reply',
        transcript: text,
        spokenReply: `I found ${summaryList} from ${restaurantName} on the menu! Please tell me ${missingParts.join(' and ')} so I can place the order.`,
        modelUsed: 'voice_order_matcher'
      };
    }
  }

  // 4. General Voice Command (Owner assistant OR Customer discovery)
  if (params.userRole === 'restaurant_owner' && params.restaurantId) {
    const ownerRes = await runRestaurantOwnerAssistant({
      restaurantId: params.restaurantId,
      userId: params.userId || 'owner',
      prompt: text,
      demoContext: params.demoContext
    });
    return {
      action: 'reply',
      transcript: text,
      spokenReply: stripMarkdownForSpeech(ownerRes.reply),
      modelUsed: ownerRes.modelUsed
    };
  }

  const discovery = await runCustomerDiscoveryAI({
    query: text,
    city: params.city || 'All',
    userId: params.userId,
    demoContext: params.demoContext
  });

  return {
    action: 'search',
    transcript: text,
    spokenReply: stripMarkdownForSpeech(discovery.answer),
    modelUsed: discovery.modelUsed,
    searchData: discovery
  };
}
