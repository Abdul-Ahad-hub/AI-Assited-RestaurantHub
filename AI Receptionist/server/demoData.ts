import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getMinNextBid, roundMoney } from './bidding';
import {
  generateMenuDraftFromPrompt,
  runCustomerDiscoveryAI,
  runRestaurantOwnerAssistant,
  processVoiceCommandAI
} from './ai';

/**
 * Memory-bounded Map with TTL expiration and oldest-entry LRU eviction.
 * Prevents unbounded memory growth under heavy concurrent traffic.
 */
export class BoundedLruMap<K, V> {
  private readonly store = new Map<K, { value: V; expiresAt: number }>();

  constructor(
    private readonly maxSize: number,
    private readonly ttlMs: number
  ) {}

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    const now = Date.now();
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxSize) {
      // Evict expired first, otherwise evict oldest (LRU head)
      let evicted = false;
      for (const [k, v] of this.store) {
        if (now > v.expiresAt) {
          this.store.delete(k);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
    }
    this.store.set(key, { value, expiresAt: now + this.ttlMs });
  }

  delete(key: K): void {
    this.store.delete(key);
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  get size(): number {
    return this.store.size;
  }
}

export const DEMO_AI_MESSAGE_LIMIT = 5;
const DEMO_TOKEN_PREFIX = 'demo_';
const MAX_DEMO_ORDERS = 100;
const MAX_DEMO_BIDS = 100;
const MAX_DEMO_REVIEWS = 100;
const MAX_DEMO_FOODS = 120;
const MAX_DEMO_NOTIFICATIONS = 100;
const MAX_DEMO_AUDIT_LOGS = 100;
const MAX_DEMO_PAYMENTS = 100;

function trimArray<T>(arr: T[], max: number) {
  if (arr.length > max) {
    arr.length = max;
  }
}

function sendJson(res: ServerResponse, status: number, data: any) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function parseBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 5 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

// Strictly bounded in-memory session and quota stores
export const demoSessions = new BoundedLruMap<string, { userId: string }>(5000, 30 * 60 * 1000);
const demoAiCounts = new BoundedLruMap<string, number>(10000, 60 * 60 * 1000);

interface DemoUser {
  id: string;
  name: string;
  email: string;
  password: string;
  role: 'customer' | 'restaurant_owner' | 'admin';
  phone: string;
  city: string;
  address: string;
  avatar_url: string;
  status: 'active' | 'suspended';
  preferences: Record<string, any>;
  created_at: string;
}

interface DemoStore {
  users: DemoUser[];
  restaurants: any[];
  categories: any[];
  foodItems: any[];
  offers: any[];
  branches: any[];
  reviews: any[];
  favourites: { id: string; user_id: string; restaurant_id: string; created_at: string }[];
  campaigns: any[];
  bids: any[];
  orders: any[];
  payments: any[];
  notifications: any[];
  auditLogs: any[];
}

function buildDemoStore(): DemoStore {
  const now = new Date().toISOString();
  const futureEnd = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString();

  const users: DemoUser[] = [
    {
      id: 'usr_admin_1',
      name: 'Zainab Mirza (Platform Admin)',
      email: 'admin@restauranthub.com',
      password: 'Password123!',
      role: 'admin',
      phone: '+92 300 1112233',
      city: 'Karachi',
      address: 'Restaurant Hub HQ, Clifton Block 4, Karachi',
      avatar_url: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?auto=format&fit=crop&w=250&q=80',
      status: 'active',
      preferences: { theme: 'light', notifications: true },
      created_at: now
    },
    {
      id: 'usr_owner_abdul',
      name: 'Abdul Ahad',
      email: 'owner@abdulahadkitchen.com',
      password: 'Password123!',
      role: 'restaurant_owner',
      phone: '+92 321 8889900',
      city: 'Karachi',
      address: 'Plot 14-C, Bukhari Commercial, DHA Phase 6, Karachi',
      avatar_url: 'https://images.unsplash.com/photo-1560250097-0b93528c311a?auto=format&fit=crop&w=250&q=80',
      status: 'active',
      preferences: { notifications: true },
      created_at: now
    },
    {
      id: 'usr_owner_zaffran',
      name: 'Chef Tariq Mehmood',
      email: 'owner@zaffran.com',
      password: 'Password123!',
      role: 'restaurant_owner',
      phone: '+92 333 4445566',
      city: 'Karachi',
      address: 'Tipu Sultan Road, Karachi',
      avatar_url: 'https://images.unsplash.com/photo-1583394838336-acd977736f90?auto=format&fit=crop&w=250&q=80',
      status: 'active',
      preferences: { notifications: true },
      created_at: now
    },
    {
      id: 'usr_owner_smash',
      name: 'Hamza Siddiqui',
      email: 'owner@craftsmash.com',
      password: 'Password123!',
      role: 'restaurant_owner',
      phone: '+92 301 7776655',
      city: 'Lahore',
      address: 'MM Alam Road, Gulberg III, Lahore',
      avatar_url: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=250&q=80',
      status: 'active',
      preferences: { notifications: true },
      created_at: now
    },
    {
      id: 'usr_customer_1',
      name: 'Sarah Ahmed',
      email: 'customer@restauranthub.com',
      password: 'Password123!',
      role: 'customer',
      phone: '+92 345 2223344',
      city: 'Karachi',
      address: 'House 42, Street 10, DHA Phase 5, Karachi',
      avatar_url: 'https://images.unsplash.com/photo-1544005313-94ddf0286df2?auto=format&fit=crop&w=250&q=80',
      status: 'active',
      preferences: { dietary: ['Halal'] },
      created_at: now
    },
    {
      id: 'usr_customer_2',
      name: 'Omar Farooq',
      email: 'omar@example.com',
      password: 'Password123!',
      role: 'customer',
      phone: '+92 312 9988776',
      city: 'Karachi',
      address: 'Apartment 8B, Clifton, Karachi',
      avatar_url: '',
      status: 'active',
      preferences: { dietary: ['Halal'] },
      created_at: now
    }
  ];

  const restaurants = [
    {
      id: 'rest_abdul_ahad',
      owner_id: 'usr_owner_abdul',
      name: "Abdul Ahad's Kitchen",
      slug: 'abdul-ahads-kitchen',
      description: 'Signature Mughal & Royal Pakistani dining with charcoal BBQ, biryanis, and slow simmered karahis.',
      cuisine: 'Pakistani & Mughal',
      secondary_cuisines: ['BBQ & Grill', 'Biryani & Rice'],
      price_range: '$$',
      city: 'Karachi',
      area: 'DHA Phase 6',
      address: 'Plot 14-C, Bukhari Commercial, DHA Phase 6, Karachi',
      latitude: 24.7936,
      longitude: 67.0642,
      phone: '+92 321 8889900',
      email: 'owner@abdulahadkitchen.com',
      opening_hours: { monday: '12:00 PM - 12:00 AM', friday: '1:30 PM - 1:00 AM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true, familySeating: true },
      logo_url: 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.9,
      review_count: 142,
      profile_views: 1940,
      menu_views: 1620,
      search_appearances: 3410,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 1,
      is_trending: 1,
      delivery_fee: 1.99,
      min_order: 10,
      delivery_time_min: 25,
      delivery_time_max: 35,
      created_at: now
    },
    {
      id: 'rest_zaffran',
      owner_id: 'usr_owner_zaffran',
      name: 'Zaffran Royal Darbar',
      slug: 'zaffran-royal-darbar',
      description: 'Hand pounded dum biryanis, saffron curries, and Peshawari namkeen gosht.',
      cuisine: 'Pakistani & Mughal',
      secondary_cuisines: ['Afghani', 'BBQ & Grill'],
      price_range: '$$$',
      city: 'Karachi',
      area: 'Tipu Sultan',
      address: 'Main Tipu Sultan Road, Karachi',
      latitude: 24.8782,
      longitude: 67.0793,
      phone: '+92 333 4445566',
      email: 'owner@zaffran.com',
      opening_hours: { monday: '12:00 PM - 11:30 PM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1544148103-0773bf10d330?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1552566626-52f8b828add9?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.8,
      review_count: 98,
      profile_views: 1410,
      menu_views: 1120,
      search_appearances: 2290,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 1,
      is_trending: 1,
      delivery_fee: 2.49,
      min_order: 15,
      delivery_time_min: 30,
      delivery_time_max: 45,
      created_at: now
    },
    {
      id: 'rest_smash',
      owner_id: 'usr_owner_smash',
      name: 'Craft Smash & Co.',
      slug: 'craft-smash-and-co',
      description: 'Crispy lace edged wagyu smash burgers, truffle fries, and milkshakes.',
      cuisine: 'Burgers & American',
      secondary_cuisines: ['Fast Food'],
      price_range: '$$',
      city: 'Lahore',
      area: 'Gulberg III',
      address: 'MM Alam Road, Gulberg III, Lahore',
      latitude: 31.5126,
      longitude: 74.3519,
      phone: '+92 301 7776655',
      email: 'owner@craftsmash.com',
      opening_hours: { monday: '11:30 AM - 2:00 AM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1550547660-d9450f859349?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.7,
      review_count: 86,
      profile_views: 1210,
      menu_views: 980,
      search_appearances: 1870,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 1,
      is_trending: 1,
      delivery_fee: 1.49,
      min_order: 8,
      delivery_time_min: 20,
      delivery_time_max: 30,
      created_at: now
    },
    {
      id: 'rest_napoli',
      owner_id: 'usr_owner_zaffran',
      name: 'Forno Di Napoli',
      slug: 'forno-di-napoli',
      description: 'Cold fermented Neapolitan sourdough pizzas baked with San Marzano tomatoes.',
      cuisine: 'Italian & Pizza',
      secondary_cuisines: ['Pasta'],
      price_range: '$$$',
      city: 'Karachi',
      area: 'Clifton Block 4',
      address: 'Street 7, Clifton Block 4, Karachi',
      latitude: 24.8138,
      longitude: 67.0303,
      phone: '+92 333 9991122',
      email: 'owner@zaffran.com',
      opening_hours: { monday: '12:30 PM - 11:30 PM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1574071318508-1cdbab80d002?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1513104890138-7c749659a591?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.8,
      review_count: 74,
      profile_views: 990,
      menu_views: 840,
      search_appearances: 1520,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 0,
      is_trending: 1,
      delivery_fee: 2.25,
      min_order: 12,
      delivery_time_min: 28,
      delivery_time_max: 40,
      created_at: now
    },
    {
      id: 'rest_sakura',
      owner_id: 'usr_owner_abdul',
      name: 'Sakura Robata & Sushi',
      slug: 'sakura-robata-and-sushi',
      description: 'Contemporary Tokyo grill, fresh nigiri, and spicy miso ramen.',
      cuisine: 'Pan-Asian & Sushi',
      secondary_cuisines: ['Japanese'],
      price_range: '$$$$',
      city: 'Islamabad',
      area: 'F-7 Markaz',
      address: 'Street 12, F-7 Markaz, Islamabad',
      latitude: 33.7215,
      longitude: 73.0571,
      phone: '+92 51 2651122',
      email: 'owner@abdulahadkitchen.com',
      opening_hours: { monday: '1:00 PM - 11:30 PM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1579871494447-9811cf80d66c?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1553621042-f6e147245754?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.9,
      review_count: 63,
      profile_views: 870,
      menu_views: 720,
      search_appearances: 1340,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 0,
      is_trending: 0,
      delivery_fee: 2.99,
      min_order: 18,
      delivery_time_min: 32,
      delivery_time_max: 45,
      created_at: now
    },
    {
      id: 'rest_levant',
      owner_id: 'usr_owner_zaffran',
      name: 'Levant Mezze House',
      slug: 'levant-mezze-house',
      description: 'Charcoal grilled shawarma platters, warm hummus, and fresh flatbread.',
      cuisine: 'Middle Eastern & Arabian',
      secondary_cuisines: ['Mediterranean'],
      price_range: '$$',
      city: 'Islamabad',
      area: 'Kohsar Market',
      address: 'Kohsar Market, F-6/3, Islamabad',
      latitude: 33.7294,
      longitude: 73.0772,
      phone: '+92 51 2823344',
      email: 'owner@zaffran.com',
      opening_hours: { monday: '12:00 PM - 11:00 PM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1529006557810-274b9b2fc783?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.6,
      review_count: 49,
      profile_views: 640,
      menu_views: 510,
      search_appearances: 980,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 0,
      is_trending: 0,
      delivery_fee: 1.75,
      min_order: 10,
      delivery_time_min: 25,
      delivery_time_max: 35,
      created_at: now
    },
    {
      id: 'rest_green',
      owner_id: 'usr_owner_smash',
      name: 'Green Bowl Kitchen',
      slug: 'green-bowl-kitchen',
      description: 'Fresh grain bowls, grilled protein plates, and cold pressed juices.',
      cuisine: 'Cafe & Healthy',
      secondary_cuisines: ['Salads'],
      price_range: '$',
      city: 'Lahore',
      area: 'DHA Phase 5',
      address: 'Penta Square, DHA Phase 5, Lahore',
      latitude: 31.4622,
      longitude: 74.4114,
      phone: '+92 42 37182233',
      email: 'owner@craftsmash.com',
      opening_hours: { monday: '9:00 AM - 10:30 PM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 4.5,
      review_count: 37,
      profile_views: 510,
      menu_views: 420,
      search_appearances: 760,
      verification_status: 'verified',
      approval_status: 'approved',
      is_featured: 0,
      is_trending: 0,
      delivery_fee: 1.25,
      min_order: 7,
      delivery_time_min: 20,
      delivery_time_max: 30,
      created_at: now
    },
    {
      id: 'rest_pending_lahore',
      owner_id: 'usr_owner_smash',
      name: 'Bhatti Chai & Paratha',
      slug: 'bhatti-chai-and-paratha',
      description: 'Late night street style parathas, karak chai, and crispy omelettes.',
      cuisine: 'Pakistani & Mughal',
      secondary_cuisines: ['Cafe & Healthy'],
      price_range: '$',
      city: 'Lahore',
      area: 'Johar Town',
      address: 'Block G1, Johar Town, Lahore',
      latitude: 31.4697,
      longitude: 74.2728,
      phone: '+92 301 5556677',
      email: 'owner@craftsmash.com',
      opening_hours: { monday: '5:00 PM - 3:00 AM' },
      services: { delivery: true, pickup: true, dineIn: true, halal: true },
      logo_url: 'https://images.unsplash.com/photo-1565557623262-b51c2513a641?auto=format&fit=crop&w=300&q=80',
      cover_url: 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=1400&q=80',
      gallery: [],
      rating_avg: 0,
      review_count: 0,
      profile_views: 12,
      menu_views: 8,
      search_appearances: 20,
      verification_status: 'pending',
      approval_status: 'pending',
      is_featured: 0,
      is_trending: 0,
      delivery_fee: 0.99,
      min_order: 5,
      delivery_time_min: 15,
      delivery_time_max: 25,
      created_at: now
    }
  ];

  const categories = [
    { id: 'cat_aa_1', restaurant_id: 'rest_abdul_ahad', name: 'Appetizers', description: 'Charcoal grilled starters', sort_order: 1, is_active: 1, created_at: now },
    { id: 'cat_aa_2', restaurant_id: 'rest_abdul_ahad', name: 'Main Course', description: 'Curries, biryanis & karahis', sort_order: 2, is_active: 1, created_at: now },
    { id: 'cat_aa_3', restaurant_id: 'rest_abdul_ahad', name: 'Breads', description: 'Clay oven naans', sort_order: 3, is_active: 1, created_at: now },
    { id: 'cat_zf_1', restaurant_id: 'rest_zaffran', name: 'Royal Biryanis', description: 'Slow cooked dum specialties', sort_order: 1, is_active: 1, created_at: now },
    { id: 'cat_sm_1', restaurant_id: 'rest_smash', name: 'Smash Burgers', description: 'Seared wagyu & angus patties', sort_order: 1, is_active: 1, created_at: now },
    { id: 'cat_np_1', restaurant_id: 'rest_napoli', name: 'Wood Fired Pizzas', description: 'Sourdough pizzas', sort_order: 1, is_active: 1, created_at: now },
    { id: 'cat_sk_1', restaurant_id: 'rest_sakura', name: 'Rolls & Ramen', description: 'Fresh sushi & broths', sort_order: 1, is_active: 1, created_at: now },
    { id: 'cat_lv_1', restaurant_id: 'rest_levant', name: 'Grill & Mezze', description: 'Shawarma & wraps', sort_order: 1, is_active: 1, created_at: now },
    { id: 'cat_gr_1', restaurant_id: 'rest_green', name: 'Bowls & Salads', description: 'Affordable healthy bowls', sort_order: 1, is_active: 1, created_at: now }
  ];

  const foodItems = [
    {
      id: 'food_aa_1',
      restaurant_id: 'rest_abdul_ahad',
      category_id: 'cat_aa_1',
      category_name: 'Appetizers',
      restaurant_name: "Abdul Ahad's Kitchen",
      restaurant_slug: 'abdul-ahads-kitchen',
      restaurant_city: 'Karachi',
      restaurant_rating: 4.9,
      name: 'Seekh Kebab',
      description: 'Minced lamb mixed with fresh herbs and spices, grilled over glowing charcoal.',
      price: 12.99,
      discounted_price: null,
      image_url: 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Pakistani & Mughal',
      tags: ['Halal', 'Charcoal Grill'],
      variations: [
        { name: 'Regular (4 Pcs)', priceDelta: 0 },
        { name: 'Family Platter (8 Pcs)', priceDelta: 10 }
      ],
      addons: [{ name: 'Mint Chutney', price: 0.99 }],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 320,
      created_at: now
    },
    {
      id: 'food_aa_2',
      restaurant_id: 'rest_abdul_ahad',
      category_id: 'cat_aa_2',
      category_name: 'Main Course',
      restaurant_name: "Abdul Ahad's Kitchen",
      restaurant_slug: 'abdul-ahads-kitchen',
      restaurant_city: 'Karachi',
      restaurant_rating: 4.9,
      name: 'Chicken Biryani',
      description: 'Aromatic basmati rice layered with spiced chicken and saffron.',
      price: 16.99,
      discounted_price: 14.99,
      image_url: 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Pakistani & Mughal',
      tags: ['Halal', 'Bestseller'],
      variations: [
        { name: 'Single Serving', priceDelta: 0 },
        { name: 'Double Serving', priceDelta: 9 }
      ],
      addons: [{ name: 'Zeera Raita', price: 1.25 }],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 540,
      created_at: now
    },
    {
      id: 'food_aa_3',
      restaurant_id: 'rest_abdul_ahad',
      category_id: 'cat_aa_2',
      category_name: 'Main Course',
      restaurant_name: "Abdul Ahad's Kitchen",
      restaurant_slug: 'abdul-ahads-kitchen',
      restaurant_city: 'Karachi',
      restaurant_rating: 4.9,
      name: 'Mutton Karahi',
      description: 'Tender goat meat cooked with tomatoes, ginger, and crushed black pepper.',
      price: 22.99,
      discounted_price: null,
      image_url: 'https://images.unsplash.com/photo-1585937421612-70a008356fbe?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Pakistani & Mughal',
      tags: ['Halal'],
      variations: [{ name: 'Half Kg', priceDelta: 0 }],
      addons: [],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 410,
      created_at: now
    },
    {
      id: 'food_aa_4',
      restaurant_id: 'rest_abdul_ahad',
      category_id: 'cat_aa_3',
      category_name: 'Breads',
      restaurant_name: "Abdul Ahad's Kitchen",
      restaurant_slug: 'abdul-ahads-kitchen',
      restaurant_city: 'Karachi',
      restaurant_rating: 4.9,
      name: 'Garlic Naan',
      description: 'Soft clay oven bread brushed with roasted garlic butter.',
      price: 3.5,
      discounted_price: null,
      image_url: 'https://images.unsplash.com/photo-1565557623262-b51c2513a641?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Pakistani & Mughal',
      tags: ['Vegetarian'],
      variations: [{ name: '1 Piece', priceDelta: 0 }],
      addons: [],
      is_available: true,
      is_popular: true,
      is_trending: false,
      order_count: 680,
      created_at: now
    },
    {
      id: 'food_sm_1',
      restaurant_id: 'rest_smash',
      category_id: 'cat_sm_1',
      category_name: 'Smash Burgers',
      restaurant_name: 'Craft Smash & Co.',
      restaurant_slug: 'craft-smash-and-co',
      restaurant_city: 'Lahore',
      restaurant_rating: 4.7,
      name: 'Classic Smash Burger',
      description: 'Crispy seared beef patty with cheddar, pickles, and house sauce.',
      price: 9.99,
      discounted_price: 7.99,
      image_url: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Burgers & American',
      tags: ['Halal', 'Value'],
      variations: [{ name: 'Double Patty', priceDelta: 0 }],
      addons: [{ name: 'Fries', price: 2.5 }],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 375,
      created_at: now
    },
    {
      id: 'food_gr_1',
      restaurant_id: 'rest_green',
      category_id: 'cat_gr_1',
      category_name: 'Bowls & Salads',
      restaurant_name: 'Green Bowl Kitchen',
      restaurant_slug: 'green-bowl-kitchen',
      restaurant_city: 'Lahore',
      restaurant_rating: 4.5,
      name: 'Grilled Chicken Rice Bowl',
      description: 'Herb grilled chicken over seasoned rice with crisp greens.',
      price: 6.99,
      discounted_price: 5.99,
      image_url: 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Cafe & Healthy',
      tags: ['Halal', 'Affordable'],
      variations: [{ name: 'Regular Bowl', priceDelta: 0 }],
      addons: [],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 240,
      created_at: now
    },
    {
      id: 'food_lv_1',
      restaurant_id: 'rest_levant',
      category_id: 'cat_lv_1',
      category_name: 'Grill & Mezze',
      restaurant_name: 'Levant Mezze House',
      restaurant_slug: 'levant-mezze-house',
      restaurant_city: 'Islamabad',
      restaurant_rating: 4.6,
      name: 'Chicken Shawarma Wrap',
      description: 'Charcoal roasted chicken wrapped in warm flatbread with garlic sauce.',
      price: 5.5,
      discounted_price: null,
      image_url: 'https://images.unsplash.com/photo-1529006557810-274b9b2fc783?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Middle Eastern & Arabian',
      tags: ['Halal', 'Affordable'],
      variations: [{ name: 'Regular', priceDelta: 0 }],
      addons: [],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 310,
      created_at: now
    },
    {
      id: 'food_zf_1',
      restaurant_id: 'rest_zaffran',
      category_id: 'cat_zf_1',
      category_name: 'Royal Biryanis',
      restaurant_name: 'Zaffran Royal Darbar',
      restaurant_slug: 'zaffran-royal-darbar',
      restaurant_city: 'Karachi',
      restaurant_rating: 4.8,
      name: 'Zafrani Dum Biryani',
      description: 'Slow braised mutton layered with saffron basmati rice.',
      price: 18.5,
      discounted_price: null,
      image_url: 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Pakistani & Mughal',
      tags: ['Halal'],
      variations: [{ name: 'Regular', priceDelta: 0 }],
      addons: [],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 290,
      created_at: now
    },
    {
      id: 'food_np_1',
      restaurant_id: 'rest_napoli',
      category_id: 'cat_np_1',
      category_name: 'Wood Fired Pizzas',
      restaurant_name: 'Forno Di Napoli',
      restaurant_slug: 'forno-di-napoli',
      restaurant_city: 'Karachi',
      restaurant_rating: 4.8,
      name: 'Margherita Sourdough Pizza',
      description: 'San Marzano tomato base, fresh mozzarella, and sweet basil.',
      price: 13.5,
      discounted_price: 11.5,
      image_url: 'https://images.unsplash.com/photo-1574071318508-1cdbab80d002?auto=format&fit=crop&w=600&q=80',
      cuisine: 'Italian & Pizza',
      tags: ['Vegetarian'],
      variations: [{ name: '12 Inch', priceDelta: 0 }],
      addons: [],
      is_available: true,
      is_popular: true,
      is_trending: true,
      order_count: 260,
      created_at: now
    }
  ];

  const campaigns = [
    {
      id: 'camp_featured_top',
      title: 'Placement Ranking',
      city: 'All',
      slot_count: 3,
      min_opening_bid: 0.1,
      min_bid_increment: 0.01,
      status: 'active',
      starts_at: now,
      ends_at: futureEnd,
      rules: { pricingModel: 'dynamic_scaling_step', stepPercent: 5, stepFloor: 0.01, openingBid: 0.1 },
      created_at: now
    }
  ];

  const bids = [
    {
      id: 'bid_demo_1',
      campaign_id: 'camp_featured_top',
      restaurant_id: 'rest_abdul_ahad',
      amount: 1.5,
      status: 'leading',
      payment_status: 'paid',
      placed_by_user_id: 'usr_owner_abdul',
      notes: 'Opening placement bid',
      created_at: now
    },
    {
      id: 'bid_demo_2',
      campaign_id: 'camp_featured_top',
      restaurant_id: 'rest_zaffran',
      amount: 1.2,
      status: 'active_runner_up',
      payment_status: 'paid',
      placed_by_user_id: 'usr_owner_zaffran',
      notes: 'Runner up bid',
      created_at: now
    },
    {
      id: 'bid_demo_3',
      campaign_id: 'camp_featured_top',
      restaurant_id: 'rest_smash',
      amount: 0.85,
      status: 'active_runner_up',
      payment_status: 'paid',
      placed_by_user_id: 'usr_owner_smash',
      notes: 'Lahore spotlight bid',
      created_at: now
    }
  ];

  const offers = [
    {
      id: 'off_aa_1',
      restaurant_id: 'rest_abdul_ahad',
      restaurant_name: "Abdul Ahad's Kitchen",
      restaurant_slug: 'abdul-ahads-kitchen',
      restaurant_city: 'Karachi',
      title: '15% Off Royal Feast Orders',
      description: 'Save 15% on orders above $20 with code ROYAL15',
      code: 'ROYAL15',
      discount_type: 'percentage',
      discount_value: 15,
      min_order_amount: 20,
      valid_until: futureEnd,
      is_active: 1,
      created_at: now
    }
  ];

  const reviews = [
    {
      id: 'rev_demo_1',
      restaurant_id: 'rest_abdul_ahad',
      customer_id: 'usr_customer_1',
      customer_name: 'Sarah Ahmed',
      rating: 5,
      comment: 'Fresh food and honest pricing compared to other delivery apps.',
      images: [],
      owner_reply: 'Thank you Sarah!',
      owner_reply_at: now,
      helpful_count: 14,
      is_verified_order: true,
      status: 'published',
      created_at: now
    }
  ];

  const branches = [
    {
      id: 'br_aa_1',
      restaurant_id: 'rest_abdul_ahad',
      name: 'DHA Phase 6 Flagship',
      city: 'Karachi',
      area: 'Bukhari Commercial',
      address: 'Plot 14-C, Bukhari Commercial, DHA Phase 6, Karachi',
      phone: '+92 321 8889900',
      opening_hours: '12:00 PM - 12:00 AM',
      is_main: 1,
      status: 'active',
      created_at: now
    }
  ];

  return {
    users,
    restaurants,
    categories,
    foodItems,
    offers,
    branches,
    reviews,
    favourites: [{ id: 'fav_1', user_id: 'usr_customer_1', restaurant_id: 'rest_abdul_ahad', created_at: now }],
    campaigns,
    bids,
    orders: [], // ZERO hardcoded orders
    payments: [],
    notifications: [],
    auditLogs: []
  };
}

const demoStore: DemoStore = buildDemoStore();
const DEMO_EMAILS = new Set(demoStore.users.map(u => u.email.toLowerCase()));

export function isDemoToken(token: string): boolean {
  return Boolean(token && token.startsWith(DEMO_TOKEN_PREFIX));
}

export function isDemoEmail(email: string): boolean {
  return DEMO_EMAILS.has(email.trim().toLowerCase());
}

/**
 * Authenticates a hardcoded demo user purely in memory (zero DB access).
 * Returns `{ status, data }` matching `/api/auth/login`.
 */
export function loginDemoUser(email: string, password: string): { status: number; data: any } {
  const normalized = String(email || '').trim().toLowerCase();
  const found = demoStore.users.find(u => u.email.toLowerCase() === normalized);
  if (!found || found.password !== password) {
    return { status: 401, data: { error: 'Invalid email or password.' } };
  }
  if (found.status === 'suspended') {
    return { status: 403, data: { error: 'This account has been suspended.' } };
  }
  const newToken = `${DEMO_TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
  demoSessions.set(newToken, { userId: found.id });
  pushAudit(found.id, found.role, 'DEMO_LOGIN', 'user', found.id, { email: found.email });

  const ownedRestaurants =
    found.role === 'restaurant_owner' || found.role === 'admin'
      ? demoStore.restaurants
          .filter(r => r.owner_id === found.id)
          .map(r => ({
            id: r.id,
            name: r.name,
            slug: r.slug,
            approval_status: r.approval_status,
            verification_status: r.verification_status,
            city: r.city,
            cuisine: r.cuisine,
            rating_avg: r.rating_avg
          }))
      : [];

  return {
    status: 200,
    data: {
      token: newToken,
      user: sanitizeDemoUser(found),
      ownedRestaurants,
      isDemoUser: true,
      demoAiUsage: getDemoAiUsage(newToken)
    }
  };
}

function getDemoUserByToken(token: string): DemoUser | null {
  const session = demoSessions.get(token);
  if (!session) return null;
  const user = demoStore.users.find(u => u.id === session.userId);
  return user && user.status !== 'suspended' ? user : null;
}

function sanitizeDemoUser(u: DemoUser) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    phone: u.phone,
    city: u.city,
    address: u.address,
    avatar_url: u.avatar_url,
    status: u.status,
    preferences: u.preferences
  };
}

function getActiveBid(restaurantId: string): number {
  let best = 0;
  for (const b of demoStore.bids) {
    if (b.restaurant_id === restaurantId && (b.status === 'leading' || b.status === 'active_runner_up')) {
      const amt = Number(b.amount || 0);
      if (amt > best) best = amt;
    }
  }
  return best;
}

function formatDemoPublicRestaurant(r: any, bidRank?: number) {
  const activeBid = getActiveBid(r.id);
  return {
    id: r.id,
    owner_id: r.owner_id,
    name: r.name,
    slug: r.slug,
    description: r.description,
    cuisine: r.cuisine,
    secondary_cuisines: r.secondary_cuisines || [],
    price_range: r.price_range,
    city: r.city,
    area: r.area,
    address: r.address,
    latitude: r.latitude,
    longitude: r.longitude,
    phone: r.phone,
    email: r.email,
    opening_hours: r.opening_hours || {},
    services: r.services || {},
    logo_url: r.logo_url,
    cover_url: r.cover_url,
    gallery: r.gallery || [],
    rating_avg: Number(r.rating_avg || 0),
    review_count: Number(r.review_count || 0),
    verification_status: r.verification_status,
    approval_status: r.approval_status,
    is_featured: Boolean(r.is_featured || activeBid > 0),
    is_trending: Boolean(r.is_trending),
    is_sponsored: activeBid > 0,
    bid_rank: bidRank,
    delivery_fee: Number(r.delivery_fee || 0),
    min_order: Number(r.min_order || 0),
    delivery_time_min: Number(r.delivery_time_min || 25),
    delivery_time_max: Number(r.delivery_time_max || 40),
    created_at: r.created_at
  };
}

function getDemoAiUsage(token: string) {
  const used = demoAiCounts.get(token) || 0;
  return {
    isDemo: true,
    used,
    limit: DEMO_AI_MESSAGE_LIMIT,
    remaining: Math.max(0, DEMO_AI_MESSAGE_LIMIT - used)
  };
}

function consumeDemoAiQuota(token: string) {
  const used = demoAiCounts.get(token) || 0;
  if (used >= DEMO_AI_MESSAGE_LIMIT) {
    return { allowed: false, used, limit: DEMO_AI_MESSAGE_LIMIT, remaining: 0 };
  }
  const next = used + 1;
  demoAiCounts.set(token, next);
  return {
    allowed: true,
    used: next,
    limit: DEMO_AI_MESSAGE_LIMIT,
    remaining: Math.max(0, DEMO_AI_MESSAGE_LIMIT - next)
  };
}

function buildDemoAiContext() {
  const restaurants = demoStore.restaurants
    .filter(r => r.approval_status === 'approved')
    .map(r => ({
      ...r,
      active_bid_amount: getActiveBid(r.id),
      services_json: JSON.stringify(r.services || {})
    }));
  const foods = demoStore.foodItems.filter(f => f.is_available !== false);
  return { restaurants, foods, skipDbLog: true };
}

function buildDemoOwnerAiContext(restaurantId: string) {
  const rest = demoStore.restaurants.find(r => r.id === restaurantId);
  if (!rest) return { skipDbLog: true };
  const foods = demoStore.foodItems.filter(f => f.restaurant_id === restaurantId);
  const reviews = demoStore.reviews.filter(rv => rv.restaurant_id === restaurantId && rv.status === 'published');
  const orders = demoStore.orders.filter(o => o.restaurant_id === restaurantId && o.status !== 'Cancelled');
  const totalRevenue = orders.reduce((s, o) => s + Number(o.total || 0), 0);
  return {
    skipDbLog: true,
    restaurantSnapshot: {
      name: rest.name,
      rating_avg: rest.rating_avg,
      review_count: rest.review_count,
      profile_views: rest.profile_views,
      menu_views: rest.menu_views,
      totalOrders: orders.length,
      totalRevenue,
      foods,
      reviews
    }
  };
}

function pushNotification(params: {
  userId?: string | null;
  restaurantId?: string | null;
  roleTarget?: string;
  type: string;
  title: string;
  message: string;
  linkView?: string;
}) {
  demoStore.notifications.unshift({
    id: `ntf_${crypto.randomUUID().slice(0, 10)}`,
    user_id: params.userId || null,
    restaurant_id: params.restaurantId || null,
    role_target: params.roleTarget || '',
    type: params.type,
    title: params.title,
    message: params.message,
    link_view: params.linkView || '',
    is_read: 0,
    created_at: new Date().toISOString()
  });
  trimArray(demoStore.notifications, MAX_DEMO_NOTIFICATIONS);
}

function pushAudit(actorId: string | null, role: string, action: string, entityType: string, entityId: string, details: Record<string, any> = {}) {
  demoStore.auditLogs.unshift({
    id: `aud_${crypto.randomUUID().slice(0, 10)}`,
    actor_user_id: actorId,
    actor_role: role,
    action,
    entity_type: entityType,
    entity_id: entityId,
    details_json: JSON.stringify(details),
    created_at: new Date().toISOString()
  });
  trimArray(demoStore.auditLogs, MAX_DEMO_AUDIT_LOGS);
}

/**
 * Handles demo login and ALL requests bearing a `demo_` Bearer token purely in memory.
 * Zero SQLite or PostgreSQL reads or writes ever happen here.
 */
export async function handleDemoApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  parsedUrl: URL,
  token: string
): Promise<boolean> {
  // 1. DEMO LOGIN (intercepted before SQLite!)
  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await parseBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const found = demoStore.users.find(u => u.email.toLowerCase() === email);
    if (!found || found.password !== password) {
      sendJson(res, 401, { error: 'Invalid email or password.' });
      return true;
    }
    if (found.status === 'suspended') {
      sendJson(res, 403, { error: 'This account has been suspended.' });
      return true;
    }
    const newToken = `${DEMO_TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
    demoSessions.set(newToken, { userId: found.id });
    pushAudit(found.id, found.role, 'DEMO_LOGIN', 'user', found.id, { email: found.email });

    const ownedRestaurants =
      found.role === 'restaurant_owner' || found.role === 'admin'
        ? demoStore.restaurants
            .filter(r => r.owner_id === found.id)
            .map(r => ({
              id: r.id,
              name: r.name,
              slug: r.slug,
              approval_status: r.approval_status,
              verification_status: r.verification_status,
              city: r.city,
              cuisine: r.cuisine,
              rating_avg: r.rating_avg
            }))
        : [];

    sendJson(res, 200, {
      token: newToken,
      user: sanitizeDemoUser(found),
      ownedRestaurants,
      isDemoUser: true,
      demoAiUsage: getDemoAiUsage(newToken)
    });
    return true;
  }

  const user = getDemoUserByToken(token);

  if (pathname === '/api/auth/logout' && method === 'POST') {
    demoSessions.delete(token);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/api/auth/me' && method === 'GET') {
    if (!user) {
      sendJson(res, 200, { user: null, ownedRestaurants: [], unreadNotifications: 0 });
      return true;
    }
    const ownedRestaurants =
      user.role === 'restaurant_owner' || user.role === 'admin'
        ? demoStore.restaurants
            .filter(r => r.owner_id === user.id)
            .map(r => ({
              id: r.id,
              name: r.name,
              slug: r.slug,
              approval_status: r.approval_status,
              verification_status: r.verification_status,
              city: r.city,
              cuisine: r.cuisine,
              rating_avg: r.rating_avg
            }))
        : [];
    const unread = demoStore.notifications.filter(
      n => (n.user_id === user.id || (n.role_target && n.role_target === user.role)) && !n.is_read
    ).length;

    sendJson(res, 200, {
      user: sanitizeDemoUser(user),
      ownedRestaurants,
      unreadNotifications: unread,
      isDemoUser: true,
      demoAiUsage: getDemoAiUsage(token)
    });
    return true;
  }

  if (pathname === '/api/auth/profile' && method === 'PUT') {
    if (!user) return sendJson(res, 401, { error: 'Authentication required' }), true;
    const body = await parseBody(req);
    user.name = String(body.name || user.name).trim();
    user.phone = String(body.phone ?? user.phone).trim();
    user.city = String(body.city || user.city).trim();
    user.address = String(body.address ?? user.address).trim();
    user.preferences = body.preferences || user.preferences || {};
    sendJson(res, 200, { user: sanitizeDemoUser(user) });
    return true;
  }

  // 2. DISCOVERY HOME (hardcoded in-memory demo catalog)
  if (pathname === '/api/discovery/home' && method === 'GET') {
    const city = parsedUrl.searchParams.get('city') || 'All';
    const approved = demoStore.restaurants.filter(r => r.approval_status === 'approved');
    const bidSorted = [...approved].sort((a, b) => {
      const diff = getActiveBid(b.id) - getActiveBid(a.id);
      if (diff !== 0) return diff;
      return Number(b.rating_avg || 0) - Number(a.rating_avg || 0);
    });
    const formattedAll = bidSorted.map((r, i) => formatDemoPublicRestaurant(r, i + 1));
    const cityFiltered = city && city !== 'All'
      ? formattedAll.filter(r => r.city.toLowerCase() === city.toLowerCase())
      : formattedAll;
    const pool = (cityFiltered.length > 0 ? cityFiltered : formattedAll).map((r, i) => ({
      ...r,
      bid_rank: i + 1
    }));

    const foods = demoStore.foodItems
      .filter(f => f.is_available !== false)
      .sort((a, b) => Number(a.discounted_price ?? a.price) - Number(b.discounted_price ?? b.price));
    const trendingFood = foods
      .filter(f => city === 'All' || f.restaurant_city.toLowerCase() === city.toLowerCase() || foods.length <= 4)
      .slice(0, 8);

    const cuisineImages: Record<string, string> = {
      'Pakistani & Mughal': 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?auto=format&fit=crop&w=400&q=80',
      'Burgers & American': 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=400&q=80',
      'Italian & Pizza': 'https://images.unsplash.com/photo-1574071318508-1cdbab80d002?auto=format&fit=crop&w=400&q=80',
      'Pan-Asian & Sushi': 'https://images.unsplash.com/photo-1579871494447-9811cf80d66c?auto=format&fit=crop&w=400&q=80',
      'Middle Eastern & Arabian': 'https://images.unsplash.com/photo-1529006557810-274b9b2fc783?auto=format&fit=crop&w=400&q=80',
      'Cafe & Healthy': 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=400&q=80'
    };
    const cuisineMap = new Map<string, { name: string; count: number; image: string }>();
    for (const r of formattedAll) {
      const existing = cuisineMap.get(r.cuisine);
      if (existing) existing.count += 1;
      else cuisineMap.set(r.cuisine, { name: r.cuisine, count: 1, image: cuisineImages[r.cuisine] || r.cover_url });
    }

    const liveOrders = user
      ? demoStore.orders
          .filter(o =>
            user.role === 'restaurant_owner'
              ? demoStore.restaurants.some(r => r.id === o.restaurant_id && r.owner_id === user.id)
              : o.customer_id === user.id
          )
          .slice(0, 10)
      : [];

    let biddingOverview: any = undefined;
    if (user && (user.role === 'restaurant_owner' || user.role === 'admin')) {
      const activeCampaign = demoStore.campaigns[0];
      const recentBids = [...demoStore.bids]
        .sort((a, b) => Number(b.amount) - Number(a.amount))
        .slice(0, 10)
        .map(b => {
          const rest = demoStore.restaurants.find(r => r.id === b.restaurant_id);
          return {
            ...b,
            restaurant_name: rest?.name || 'Restaurant',
            restaurant_cuisine: rest?.cuisine || '',
            restaurant_city: rest?.city || ''
          };
        });
      const highestBid = recentBids.length > 0 ? Number(recentBids[0].amount) : 0;
      const bidOpts = {
        openingBid: Number(activeCampaign?.min_opening_bid || 0.1),
        stepFloor: Number(activeCampaign?.min_bid_increment || 0.01)
      };
      const minNextBid = getMinNextBid(highestBid, bidOpts);
      const minIncrement = highestBid > 0 ? roundMoney(minNextBid - highestBid) : minNextBid;

      biddingOverview = {
        campaignTitle: activeCampaign?.title || 'Placement Ranking',
        slotCount: Number(activeCampaign?.slot_count || 3),
        highestBid,
        minIncrement,
        minNextBid,
        leadingRestaurant: formattedAll[0] || null,
        recentBids,
        allRestaurants: bidSorted.map((r, idx) => ({
          id: r.id,
          name: r.name,
          city: r.city,
          cuisine: r.cuisine,
          activeBid: getActiveBid(r.id),
          bidRank: idx + 1
        }))
      };
    }

    sendJson(res, 200, {
      sponsoredRestaurants: pool.filter(r => r.is_sponsored || r.is_featured),
      topRated: pool.slice(0, 8),
      nearby: [...pool].sort((a, b) => a.delivery_time_min - b.delivery_time_min).slice(0, 6),
      trendingRestaurants: pool.slice(0, 6),
      recentlyAdded: pool.slice(0, 4),
      trendingFood,
      popularCuisines: Array.from(cuisineMap.values()),
      specialOffers: demoStore.offers.filter(o => o.is_active),
      favouriteIds: user ? demoStore.favourites.filter(f => f.user_id === user.id).map(f => f.restaurant_id) : [],
      liveOrders,
      biddingOverview,
      cities: ['All', 'Karachi', 'Lahore', 'Islamabad']
    });
    return true;
  }

  // 3. BIDDING (owner & admin only)
  if (pathname === '/api/bidding/public-bid' && method === 'POST') {
    if (!user) return sendJson(res, 401, { error: 'Authentication required' }), true;
    if (user.role !== 'restaurant_owner' && user.role !== 'admin') {
      return sendJson(res, 403, { error: 'Bidding is available to restaurant accounts only.' }), true;
    }
    const body = await parseBody(req);
    const restaurantId = String(body.restaurantId || '').trim();
    const amount = roundMoney(Number(body.amount));
    const notes = String(body.notes || 'Placement Ranking Bid').trim();

    const restaurant = demoStore.restaurants.find(r => r.id === restaurantId);
    if (!restaurant) return sendJson(res, 404, { error: 'Restaurant not found.' }), true;
    if (user.role !== 'admin' && restaurant.owner_id !== user.id) {
      return sendJson(res, 403, { error: 'You can only bid for your own restaurant.' }), true;
    }
    const campaign = demoStore.campaigns[0];
    const currentLeading = demoStore.bids.reduce((m, b) => Math.max(m, Number(b.amount || 0)), 0);
    const bidOpts = {
      openingBid: Number(campaign?.min_opening_bid || 0.1),
      stepFloor: Number(campaign?.min_bid_increment || 0.01)
    };
    const minRequired = getMinNextBid(currentLeading, bidOpts);
    if (isNaN(amount) || amount < minRequired) {
      return sendJson(res, 400, {
        error: `Bid must be at least $${minRequired.toFixed(2)} (current top bid is $${currentLeading.toFixed(2)}).`
      }), true;
    }

    demoStore.bids.forEach(b => {
      if (b.status === 'leading') b.status = 'active_runner_up';
    });
    const bidId = `bid_${crypto.randomUUID().slice(0, 10)}`;
    demoStore.bids.unshift({
      id: bidId,
      campaign_id: campaign.id,
      restaurant_id: restaurantId,
      amount,
      status: 'leading',
      payment_status: 'paid',
      placed_by_user_id: user.id,
      notes,
      created_at: new Date().toISOString()
    });
    trimArray(demoStore.bids, MAX_DEMO_BIDS);
    restaurant.is_featured = 1;

    sendJson(res, 201, {
      ok: true,
      bidId,
      amount,
      restaurantName: restaurant.name,
      nextMinimumBid: getMinNextBid(amount, bidOpts)
    });
    return true;
  }

  // 4. RESTAURANTS SEARCH & DETAIL
  if (pathname === '/api/restaurants' && method === 'GET') {
    const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
    const city = parsedUrl.searchParams.get('city') || 'All';
    const cuisine = parsedUrl.searchParams.get('cuisine') || 'All';
    const priceRange = parsedUrl.searchParams.get('priceRange') || 'All';
    const minRating = Number(parsedUrl.searchParams.get('minRating') || 0);
    const service = parsedUrl.searchParams.get('service') || '';
    const sortBy = parsedUrl.searchParams.get('sortBy') || 'recommended';

    const results = demoStore.restaurants.filter(r => {
      if (r.approval_status !== 'approved') return false;
      if (city !== 'All' && r.city.toLowerCase() !== city.toLowerCase()) return false;
      if (cuisine !== 'All' && r.cuisine.toLowerCase() !== cuisine.toLowerCase()) return false;
      if (priceRange !== 'All' && r.price_range !== priceRange) return false;
      if (minRating > 0 && Number(r.rating_avg) < minRating) return false;
      if (service && !r.services?.[service]) return false;
      if (q) {
        const hay = `${r.name} ${r.description} ${r.cuisine} ${r.city} ${r.area}`.toLowerCase();
        const hasFood = demoStore.foodItems.some(
          f => f.restaurant_id === r.id && `${f.name} ${f.description}`.toLowerCase().includes(q)
        );
        if (!hay.includes(q) && !hasFood) return false;
      }
      return true;
    });

    results.sort((a, b) => {
      if (sortBy === 'rating') return Number(b.rating_avg) - Number(a.rating_avg);
      if (sortBy === 'delivery_time') return Number(a.delivery_time_min) - Number(b.delivery_time_min);
      if (sortBy === 'price_low') return a.price_range.length - b.price_range.length;
      const diff = getActiveBid(b.id) - getActiveBid(a.id);
      if (diff !== 0) return diff;
      return Number(b.rating_avg) - Number(a.rating_avg);
    });

    sendJson(res, 200, {
      restaurants: results.map((r, i) => formatDemoPublicRestaurant(r, i + 1)),
      total: results.length
    });
    return true;
  }

  const restDetailMatch = pathname.match(/^\/api\/restaurants\/([^/]+)$/);
  if (restDetailMatch && method === 'GET') {
    const idOrSlug = decodeURIComponent(restDetailMatch[1]);
    const row = demoStore.restaurants.find(r => r.id === idOrSlug || r.slug === idOrSlug);
    if (!row) return sendJson(res, 404, { error: 'Restaurant not found' }), true;
    sendJson(res, 200, {
      restaurant: formatDemoPublicRestaurant(row),
      categories: demoStore.categories.filter(c => c.restaurant_id === row.id),
      menuItems: demoStore.foodItems.filter(f => f.restaurant_id === row.id),
      branches: demoStore.branches.filter(b => b.restaurant_id === row.id),
      offers: demoStore.offers.filter(o => o.restaurant_id === row.id),
      reviews: demoStore.reviews.filter(rv => rv.restaurant_id === row.id && rv.status === 'published'),
      isFavourite: Boolean(user && demoStore.favourites.some(f => f.user_id === user.id && f.restaurant_id === row.id))
    });
    return true;
  }

  // 5. FOODS
  if (pathname === '/api/foods' && method === 'GET') {
    const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
    const cuisine = parsedUrl.searchParams.get('cuisine') || 'All';
    const city = parsedUrl.searchParams.get('city') || 'All';
    const maxPrice = Number(parsedUrl.searchParams.get('maxPrice') || 0);
    const sortBy = parsedUrl.searchParams.get('sortBy') || 'price_low';

    const filtered = demoStore.foodItems.filter(f => {
      if (f.is_available === false) return false;
      if (city !== 'All' && f.restaurant_city.toLowerCase() !== city.toLowerCase()) return false;
      if (cuisine !== 'All' && f.cuisine.toLowerCase() !== cuisine.toLowerCase()) return false;
      const effectivePrice = Number(f.discounted_price ?? f.price);
      if (maxPrice > 0 && effectivePrice > maxPrice) return false;
      if (q && !`${f.name} ${f.description} ${f.cuisine} ${f.restaurant_name}`.toLowerCase().includes(q)) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const pa = Number(a.discounted_price ?? a.price);
      const pb = Number(b.discounted_price ?? b.price);
      if (sortBy === 'price_high') return pb - pa;
      if (sortBy === 'rating') return Number(b.restaurant_rating || 0) - Number(a.restaurant_rating || 0);
      if (sortBy === 'popular') return Number(b.order_count || 0) - Number(a.order_count || 0);
      return pa - pb;
    });

    sendJson(res, 200, { foods: filtered });
    return true;
  }

  // 6. AI ROUTES (using hardcoded demo context + 5-message limit + zero DB logs!)
  if (pathname === '/api/ai/discovery' && method === 'POST') {
    const body = await parseBody(req);
    const query = String(body.query || '').trim();
    const city = String(body.city || 'All').trim();
    if (!query) return sendJson(res, 400, { error: 'Please provide a discovery question.' }), true;

    const quota = consumeDemoAiQuota(token);
    if (!quota.allowed) {
      return sendJson(res, 429, {
        error: 'You have reached the 5 message demo limit. Sign in to see more and continue using AI.',
        code: 'DEMO_AI_LIMIT_REACHED',
        requiresSignIn: true,
        limit: quota.limit,
        used: quota.used,
        remaining: 0
      }), true;
    }

    const result = await runCustomerDiscoveryAI({
      query,
      city,
      userId: user?.id || null,
      demoContext: buildDemoAiContext()
    });
    sendJson(res, 200, {
      ...result,
      demoAiUsage: { used: quota.used, limit: quota.limit, remaining: quota.remaining }
    });
    return true;
  }

  if (pathname === '/api/ai/voice-command' && method === 'POST') {
    const body = await parseBody(req);
    const transcript = String(body.transcript || '').trim();
    const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64.trim() : '';
    const audioMimeType = typeof body.audioMimeType === 'string' ? body.audioMimeType.trim() : 'audio/webm';
    if (!transcript && !audioBase64) {
      return sendJson(res, 400, { error: 'Please speak or provide a voice transcript.' }), true;
    }

    const quota = consumeDemoAiQuota(token);
    if (!quota.allowed) {
      return sendJson(res, 429, {
        error: 'You have reached the 5 message demo limit. Sign in to see more and continue using AI.',
        code: 'DEMO_AI_LIMIT_REACHED',
        requiresSignIn: true,
        limit: quota.limit,
        used: quota.used,
        remaining: 0
      }), true;
    }

    const restaurantId = String(body.restaurantId || 'rest_abdul_ahad').trim();
    const userRole = body.userRole || user?.role || 'customer';
    const demoContext = userRole === 'restaurant_owner'
      ? buildDemoOwnerAiContext(restaurantId)
      : buildDemoAiContext();

    const result = await processVoiceCommandAI({
      transcript,
      audioBase64: audioBase64 || undefined,
      audioMimeType: audioMimeType || undefined,
      formType: body.formType || null,
      city: String(body.city || 'All').trim(),
      restaurantId,
      userId: user?.id || null,
      history: Array.isArray(body.history) ? body.history.slice(-6) : [],
      userAddress: String(body.userAddress || user?.address || '').trim(),
      userPhone: String(body.userPhone || user?.phone || '').trim(),
      userRole,
      demoContext
    });
    sendJson(res, 200, {
      ...result,
      demoAiUsage: { used: quota.used, limit: quota.limit, remaining: quota.remaining }
    });
    return true;
  }

  // 7. ORDERS (server-side verified prices against hardcoded menu!)
  if (pathname === '/api/orders/live' && method === 'GET') {
    if (!user) return sendJson(res, 200, { orders: [] }), true;
    const orders = demoStore.orders
      .filter(o =>
        user.role === 'restaurant_owner'
          ? demoStore.restaurants.some(r => r.id === o.restaurant_id && r.owner_id === user.id)
          : o.customer_id === user.id
      )
      .slice(0, 20);
    sendJson(res, 200, { orders });
    return true;
  }

  if (pathname === '/api/orders' && method === 'POST') {
    const body = await parseBody(req);
    const restaurantId = String(body.restaurantId || 'rest_abdul_ahad').trim();
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const address = String(body.address || user?.address || '').trim();
    const phone = String(body.phone || user?.phone || '').trim();
    const customerName = String(body.customerName || user?.name || 'Demo Customer').trim();
    const orderType = ['delivery', 'pickup', 'dine_in'].includes(body.orderType) ? body.orderType : 'delivery';
    const notes = String(body.notes || '').trim();
    const source = ['web', 'voice_ai', 'chat_ai'].includes(body.source) ? body.source : 'web';

    if (rawItems.length === 0) return sendJson(res, 400, { error: 'Order must contain at least one item.' }), true;
    if (orderType === 'delivery' && address.length < 5) {
      return sendJson(res, 400, { error: 'Please provide a complete delivery address.' }), true;
    }
    if (phone.length < 6) {
      return sendJson(res, 400, { error: 'Please provide a valid contact phone number.' }), true;
    }
    const restaurant = demoStore.restaurants.find(r => r.id === restaurantId && r.approval_status === 'approved');
    if (!restaurant) return sendJson(res, 400, { error: 'Selected restaurant is not accepting orders.' }), true;

    const menuItems = demoStore.foodItems.filter(f => f.restaurant_id === restaurantId && f.is_available !== false);
    const verifiedItems: any[] = [];
    for (const reqItem of rawItems) {
      const qty = Math.max(1, Math.min(99, Math.round(Number(reqItem.quantity) || 1)));
      let matched = menuItems.find(m => m.id === reqItem.foodItemId);
      if (!matched && reqItem.name) {
        const cleanReq = String(reqItem.name).toLowerCase().trim();
        matched = menuItems.find(m => m.name.toLowerCase() === cleanReq || m.name.toLowerCase().includes(cleanReq));
      }
      if (!matched) {
        return sendJson(res, 400, { error: `Menu item "${reqItem.name || reqItem.foodItemId}" is unavailable.` }), true;
      }
      const basePrice = Number(matched.discounted_price ?? matched.price);
      const unitPrice = roundMoney(basePrice);
      const lineTotal = roundMoney(unitPrice * qty);
      verifiedItems.push({
        id: `oi_${crypto.randomUUID().slice(0, 8)}`,
        foodItemId: matched.id,
        name: matched.name,
        quantity: qty,
        price: unitPrice,
        unitPrice,
        lineTotal
      });
    }

    const subtotal = roundMoney(verifiedItems.reduce((s, it) => s + it.lineTotal, 0));
    const deliveryFee = orderType === 'delivery' ? Number(restaurant.delivery_fee || 0) : 0;
    const taxAmount = roundMoney(subtotal * 0.08);
    const total = roundMoney(subtotal + deliveryFee + taxAmount);
    const orderId = `ord_${crypto.randomUUID().slice(0, 10)}`;
    const orderNumber = `RH-${Math.floor(10000 + Math.random() * 90000)}`;
    const now = new Date().toISOString();

    const newOrder = {
      id: orderId,
      order_number: orderNumber,
      customer_id: user?.id || null,
      restaurant_id: restaurantId,
      restaurant_name: restaurant.name,
      restaurant_slug: restaurant.slug,
      restaurant_logo: restaurant.logo_url,
      customer_name: customerName,
      customer_phone: phone,
      phone,
      delivery_address: orderType === 'delivery' ? address : `${restaurant.name} (${orderType.toUpperCase()})`,
      address: orderType === 'delivery' ? address : `${restaurant.name} (${orderType.toUpperCase()})`,
      order_type: orderType,
      subtotal,
      discount_amount: 0,
      delivery_fee: deliveryFee,
      tax_amount: taxAmount,
      total,
      status: 'Pending',
      notes,
      source,
      created_at: now,
      timestamp: now,
      items: verifiedItems
    };
    demoStore.orders.unshift(newOrder);
    trimArray(demoStore.orders, MAX_DEMO_ORDERS);
    pushNotification({
      userId: restaurant.owner_id,
      restaurantId,
      type: 'new_order',
      title: `New Order ${orderNumber}`,
      message: `${customerName} placed an order totaling $${total.toFixed(2)}.`,
      linkView: 'owner'
    });
    sendJson(res, 201, { order: newOrder });
    return true;
  }

  const cancelOrderMatch = pathname.match(/^\/api\/orders\/([^/]+)\/cancel$/);
  if (cancelOrderMatch && method === 'POST') {
    const ord = demoStore.orders.find(o => o.id === cancelOrderMatch[1]);
    if (!ord) return sendJson(res, 404, { error: 'Order not found' }), true;
    ord.status = 'Cancelled';
    sendJson(res, 200, { ok: true, status: 'Cancelled' });
    return true;
  }

  // 8. CUSTOMER DASHBOARD, FAVOURITES, REVIEWS, NOTIFICATIONS
  if (pathname === '/api/customer/dashboard' && method === 'GET') {
    if (!user) return sendJson(res, 401, { error: 'Sign in required' }), true;
    const favIds = demoStore.favourites.filter(f => f.user_id === user.id).map(f => f.restaurant_id);
    sendJson(res, 200, {
      orders: demoStore.orders.filter(o => o.customer_id === user.id),
      favourites: demoStore.restaurants.filter(r => favIds.includes(r.id)).map(r => formatDemoPublicRestaurant(r)),
      reviews: demoStore.reviews.filter(rv => rv.customer_id === user.id),
      notifications: demoStore.notifications.filter(
        n => n.user_id === user.id || (n.role_target && n.role_target === user.role)
      )
    });
    return true;
  }

  if (pathname === '/api/customer/favourites/toggle' && method === 'POST') {
    if (!user) return sendJson(res, 401, { error: 'Sign in required' }), true;
    const body = await parseBody(req);
    const restaurantId = String(body.restaurantId || '').trim();
    const idx = demoStore.favourites.findIndex(f => f.user_id === user.id && f.restaurant_id === restaurantId);
    if (idx >= 0) {
      demoStore.favourites.splice(idx, 1);
      sendJson(res, 200, { isFavourite: false });
    } else {
      demoStore.favourites.push({
        id: `fav_${crypto.randomUUID().slice(0, 8)}`,
        user_id: user.id,
        restaurant_id: restaurantId,
        created_at: new Date().toISOString()
      });
      sendJson(res, 200, { isFavourite: true });
    }
    return true;
  }

  if (pathname === '/api/reviews' && method === 'POST') {
    if (!user) return sendJson(res, 401, { error: 'Sign in required' }), true;
    const body = await parseBody(req);
    const revId = `rev_${crypto.randomUUID().slice(0, 8)}`;
    demoStore.reviews.unshift({
      id: revId,
      restaurant_id: String(body.restaurantId || ''),
      customer_id: user.id,
      customer_name: user.name,
      rating: Math.max(1, Math.min(5, Math.round(Number(body.rating) || 5))),
      comment: String(body.comment || '').trim(),
      images: Array.isArray(body.images) ? body.images : [],
      owner_reply: '',
      helpful_count: 0,
      is_verified_order: true,
      status: 'published',
      created_at: new Date().toISOString()
    });
    trimArray(demoStore.reviews, MAX_DEMO_REVIEWS);
    sendJson(res, 201, { ok: true, reviewId: revId });
    return true;
  }

  const revHelpfulMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/helpful$/);
  if (revHelpfulMatch && method === 'POST') {
    const rv = demoStore.reviews.find(r => r.id === revHelpfulMatch[1]);
    if (rv) rv.helpful_count = Number(rv.helpful_count || 0) + 1;
    sendJson(res, 200, { ok: true });
    return true;
  }

  const revReportMatch = pathname.match(/^\/api\/reviews\/([^/]+)\/report$/);
  if (revReportMatch && method === 'POST') {
    const rv = demoStore.reviews.find(r => r.id === revReportMatch[1]);
    if (rv) rv.status = 'reported';
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (pathname === '/api/notifications/read-all' && method === 'POST') {
    if (!user) return sendJson(res, 401, { error: 'Unauthorized' }), true;
    demoStore.notifications.forEach(n => {
      if (n.user_id === user.id || n.role_target === user.role) n.is_read = 1;
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // 9. OWNER ENDPOINTS (with strict RBAC & tenant isolation!)
  if (pathname === '/api/owner/restaurants' && method === 'GET') {
    if (!user || (user.role !== 'restaurant_owner' && user.role !== 'admin')) {
      return sendJson(res, 403, { error: 'Restaurant Owner access required.' }), true;
    }
    const list = user.role === 'admin'
      ? demoStore.restaurants
      : demoStore.restaurants.filter(r => r.owner_id === user.id);
    sendJson(res, 200, { restaurants: list.map(r => formatDemoPublicRestaurant(r)) });
    return true;
  }

  const ownerOrderMatch = pathname.match(/^\/api\/owner\/(?:restaurants\/[^/]+\/)?orders\/([^/]+)\/status$/);
  if (ownerOrderMatch && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
    if (!user || (user.role !== 'restaurant_owner' && user.role !== 'admin')) {
      return sendJson(res, 403, { error: 'Unauthorized' }), true;
    }
    const body = await parseBody(req);
    const ord = demoStore.orders.find(o => o.id === ownerOrderMatch[1]);
    if (!ord) return sendJson(res, 404, { error: 'Order not found' }), true;
    const rest = demoStore.restaurants.find(r => r.id === ord.restaurant_id);
    if (user.role !== 'admin' && rest?.owner_id !== user.id) {
      return sendJson(res, 403, { error: 'Tenant isolation violation.' }), true;
    }
    ord.status = body.status;
    sendJson(res, 200, { ok: true, status: ord.status });
    return true;
  }

  const ownerItemMatch = pathname.match(/^\/api\/owner\/items\/([^/]+)$/);
  if (ownerItemMatch) {
    if (!user || (user.role !== 'restaurant_owner' && user.role !== 'admin')) {
      return sendJson(res, 403, { error: 'Unauthorized' }), true;
    }
    const item = demoStore.foodItems.find(f => f.id === ownerItemMatch[1]);
    if (!item) return sendJson(res, 404, { error: 'Item not found' }), true;
    const rest = demoStore.restaurants.find(r => r.id === item.restaurant_id);
    if (user.role !== 'admin' && rest?.owner_id !== user.id) {
      return sendJson(res, 403, { error: 'Tenant isolation violation.' }), true;
    }
    if (method === 'DELETE') {
      demoStore.foodItems = demoStore.foodItems.filter(f => f.id !== item.id);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === 'PUT') {
      const body = await parseBody(req);
      Object.assign(item, {
        name: body.name ?? item.name,
        description: body.description ?? item.description,
        price: body.price !== undefined ? Number(body.price) : item.price,
        is_available: body.isAvailable !== undefined ? Boolean(body.isAvailable) : item.is_available
      });
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  const ownerRestMatch = pathname.match(/^\/api\/owner\/restaurants\/([^/]+)(?:\/(.*))?$/);
  if (ownerRestMatch) {
    if (!user || (user.role !== 'restaurant_owner' && user.role !== 'admin')) {
      return sendJson(res, 403, { error: 'Restaurant Owner authorization required.' }), true;
    }
    const restaurantId = ownerRestMatch[1];
    const subPath = ownerRestMatch[2] || '';
    const restaurant = demoStore.restaurants.find(r => r.id === restaurantId);
    if (!restaurant) return sendJson(res, 404, { error: 'Restaurant not found.' }), true;
    if (user.role !== 'admin' && restaurant.owner_id !== user.id) {
      return sendJson(res, 403, { error: 'Tenant isolation violation: You do not own this restaurant.' }), true;
    }

    if (subPath === 'dashboard' && method === 'GET') {
      const orders = demoStore.orders.filter(o => o.restaurant_id === restaurantId);
      const validOrders = orders.filter(o => o.status !== 'Cancelled');
      const totalRevenue = roundMoney(validOrders.reduce((s, o) => s + Number(o.total || 0), 0));
      const activeCampaign = demoStore.campaigns[0];
      const byRest = new Map<string, number>();
      for (const b of demoStore.bids) {
        if (b.campaign_id === activeCampaign.id && (b.status === 'leading' || b.status === 'active_runner_up')) {
          byRest.set(b.restaurant_id, Math.max(byRest.get(b.restaurant_id) || 0, Number(b.amount || 0)));
        }
      }
      const ranked = Array.from(byRest.entries()).sort((a, b) => b[1] - a[1]);
      const currentLeadingBid = ranked.length > 0 ? ranked[0][1] : 0;
      const bidOpts = {
        openingBid: Number(activeCampaign.min_opening_bid || 0.1),
        stepFloor: Number(activeCampaign.min_bid_increment || 0.01)
      };
      const minNextEligibleBid = getMinNextBid(currentLeadingBid, bidOpts);
      const minIncrement = currentLeadingBid > 0 ? roundMoney(minNextEligibleBid - currentLeadingBid) : minNextEligibleBid;
      const myIdx = ranked.findIndex(x => x[0] === restaurantId);

      sendJson(res, 200, {
        restaurant: formatDemoPublicRestaurant(restaurant),
        metrics: {
          profileViews: Number(restaurant.profile_views || 0),
          menuViews: Number(restaurant.menu_views || 0),
          searchAppearances: Number(restaurant.search_appearances || 0),
          ratingAvg: Number(restaurant.rating_avg || 0),
          reviewCount: Number(restaurant.review_count || 0),
          totalOrders: validOrders.length,
          activeOrdersCount: orders.filter(o => ['Pending', 'Confirmed', 'Preparing', 'Out for Delivery'].includes(o.status)).length,
          totalRevenue
        },
        categories: demoStore.categories.filter(c => c.restaurant_id === restaurantId),
        menuItems: demoStore.foodItems.filter(f => f.restaurant_id === restaurantId),
        orders,
        reviews: demoStore.reviews.filter(rv => rv.restaurant_id === restaurantId && rv.status === 'published'),
        branches: demoStore.branches.filter(b => b.restaurant_id === restaurantId),
        offers: demoStore.offers.filter(o => o.restaurant_id === restaurantId),
        biddingStatus: {
          campaign: {
            id: activeCampaign.id,
            title: activeCampaign.title,
            slotCount: activeCampaign.slot_count,
            minOpeningBid: activeCampaign.min_opening_bid,
            minBidIncrement: minIncrement,
            endsAt: activeCampaign.ends_at,
            rules: activeCampaign.rules
          },
          currentLeadingBid,
          minNextEligibleBid,
          myCurrentRank: myIdx >= 0 ? myIdx + 1 : null,
          myHighestBid: myIdx >= 0 ? ranked[myIdx][1] : 0,
          isLeading: myIdx === 0,
          myBidHistory: demoStore.bids.filter(b => b.campaign_id === activeCampaign.id && b.restaurant_id === restaurantId)
        }
      });
      return true;
    }

    if (subPath === '' && method === 'PUT') {
      const body = await parseBody(req);
      Object.assign(restaurant, {
        name: body.name ?? restaurant.name,
        description: body.description ?? restaurant.description,
        cuisine: body.cuisine ?? restaurant.cuisine,
        city: body.city ?? restaurant.city,
        area: body.area ?? restaurant.area,
        address: body.address ?? restaurant.address,
        phone: body.phone ?? restaurant.phone
      });
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (subPath === 'categories' && method === 'POST') {
      const body = await parseBody(req);
      const catId = `cat_${crypto.randomUUID().slice(0, 8)}`;
      demoStore.categories.push({
        id: catId,
        restaurant_id: restaurantId,
        name: String(body.name || '').trim(),
        description: String(body.description || '').trim(),
        sort_order: 10,
        is_active: 1,
        created_at: new Date().toISOString()
      });
      sendJson(res, 201, { categoryId: catId });
      return true;
    }

    if (subPath === 'items' && method === 'POST') {
      const body = await parseBody(req);
      const itemId = `food_${crypto.randomUUID().slice(0, 10)}`;
      const cat = demoStore.categories.find(c => c.id === body.categoryId);
      demoStore.foodItems.unshift({
        id: itemId,
        restaurant_id: restaurantId,
        category_id: body.categoryId,
        category_name: cat?.name || 'Main Course',
        restaurant_name: restaurant.name,
        restaurant_slug: restaurant.slug,
        restaurant_city: restaurant.city,
        restaurant_rating: restaurant.rating_avg,
        name: String(body.name || '').trim(),
        description: String(body.description || '').trim(),
        price: Number(body.price || 0),
        discounted_price: body.discountedPrice ? Number(body.discountedPrice) : null,
        image_url: body.imageUrl || 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=600&q=80',
        cuisine: restaurant.cuisine,
        tags: [],
        variations: Array.isArray(body.variations) ? body.variations : [],
        addons: Array.isArray(body.addons) ? body.addons : [],
        is_available: true,
        is_popular: Boolean(body.isPopular),
        is_trending: false,
        order_count: 0,
        created_at: new Date().toISOString()
      });
      trimArray(demoStore.foodItems, MAX_DEMO_FOODS);
      sendJson(res, 201, { itemId });
      return true;
    }

    if (subPath === 'ai-menu-draft' && method === 'POST') {
      const body = await parseBody(req);
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return sendJson(res, 400, { error: 'Please enter or speak menu instructions.' }), true;
      const quota = consumeDemoAiQuota(token);
      if (!quota.allowed) {
        return sendJson(res, 429, {
          error: 'You have reached the 5 message demo limit. Sign in to see more and continue using AI.',
          code: 'DEMO_AI_LIMIT_REACHED',
          requiresSignIn: true,
          limit: quota.limit,
          used: quota.used,
          remaining: 0
        }), true;
      }
      const draft = await generateMenuDraftFromPrompt(
        prompt,
        restaurant.name,
        restaurant.cuisine,
        user.id,
        restaurantId,
        { skipDbLog: true }
      );
      sendJson(res, 200, {
        ...draft,
        demoAiUsage: { used: quota.used, limit: quota.limit, remaining: quota.remaining }
      });
      return true;
    }

    if (subPath === 'ai-menu-publish' && method === 'POST') {
      const body = await parseBody(req);
      const draftItems = Array.isArray(body.items) ? body.items : [];
      draftItems.forEach((it: any) => {
        demoStore.foodItems.unshift({
          id: `food_${crypto.randomUUID().slice(0, 10)}`,
          restaurant_id: restaurantId,
          category_id: 'cat_aa_2',
          category_name: String(it.categoryName || 'Main Course'),
          restaurant_name: restaurant.name,
          restaurant_slug: restaurant.slug,
          restaurant_city: restaurant.city,
          restaurant_rating: restaurant.rating_avg,
          name: String(it.name || '').trim(),
          description: String(it.description || '').trim(),
          price: Number(it.price || 0),
          discounted_price: null,
          image_url: 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?auto=format&fit=crop&w=600&q=80',
          cuisine: restaurant.cuisine,
          tags: ['AI Curated'],
          variations: Array.isArray(it.variations) ? it.variations : [],
          addons: Array.isArray(it.addons) ? it.addons : [],
          is_available: true,
          is_popular: false,
          is_trending: false,
          order_count: 0,
          created_at: new Date().toISOString()
        });
      });
      trimArray(demoStore.foodItems, MAX_DEMO_FOODS);
      sendJson(res, 201, { ok: true, createdCount: draftItems.length });
      return true;
    }

    if (subPath === 'ai-assistant' && method === 'POST') {
      const body = await parseBody(req);
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return sendJson(res, 400, { error: 'Prompt is required' }), true;
      const quota = consumeDemoAiQuota(token);
      if (!quota.allowed) {
        return sendJson(res, 429, {
          error: 'You have reached the 5 message demo limit. Sign in to see more and continue using AI.',
          code: 'DEMO_AI_LIMIT_REACHED',
          requiresSignIn: true,
          limit: quota.limit,
          used: quota.used,
          remaining: 0
        }), true;
      }
      const result = await runRestaurantOwnerAssistant({
        restaurantId,
        userId: user.id,
        prompt,
        demoContext: buildDemoOwnerAiContext(restaurantId)
      });
      sendJson(res, 200, {
        ...result,
        demoAiUsage: { used: quota.used, limit: quota.limit, remaining: quota.remaining }
      });
      return true;
    }

    if (subPath === 'bids' && method === 'POST') {
      if (restaurant.approval_status !== 'approved' || restaurant.verification_status !== 'verified') {
        return sendJson(res, 403, { error: 'Only verified and approved restaurants can participate in placement bidding.' }), true;
      }
      const body = await parseBody(req);
      const amount = roundMoney(Number(body.amount));
      const campaign = demoStore.campaigns[0];
      const currentLeading = demoStore.bids.reduce((m, b) => Math.max(m, Number(b.amount || 0)), 0);
      const bidOpts = {
        openingBid: Number(campaign.min_opening_bid || 0.1),
        stepFloor: Number(campaign.min_bid_increment || 0.01)
      };
      const minRequired = getMinNextBid(currentLeading, bidOpts);
      if (isNaN(amount) || amount < minRequired) {
        return sendJson(res, 400, {
          error: `Qualifying bid must be at least $${minRequired.toFixed(2)} (current leading bid is $${currentLeading.toFixed(2)}).`
        }), true;
      }
      demoStore.bids.forEach(b => {
        if (b.status === 'leading') b.status = 'active_runner_up';
      });
      const bidId = `bid_${crypto.randomUUID().slice(0, 10)}`;
      demoStore.bids.unshift({
        id: bidId,
        campaign_id: campaign.id,
        restaurant_id: restaurantId,
        amount,
        status: 'leading',
        payment_status: 'paid',
        placed_by_user_id: user.id,
        notes: String(body.notes || ''),
        created_at: new Date().toISOString()
      });
      trimArray(demoStore.bids, MAX_DEMO_BIDS);
      demoStore.payments.unshift({
        id: `pay_${crypto.randomUUID().slice(0, 8)}`,
        reference: `TXN-BID-${bidId.slice(-6).toUpperCase()}`,
        user_id: user.id,
        restaurant_id: restaurantId,
        related_type: 'bid',
        related_id: bidId,
        amount,
        platform_fee: amount,
        currency: 'USD',
        provider: 'demo_invoice',
        status: 'completed',
        created_at: new Date().toISOString()
      });
      trimArray(demoStore.payments, MAX_DEMO_PAYMENTS);
      sendJson(res, 201, {
        ok: true,
        bidId,
        amount,
        nextMinimumBid: getMinNextBid(amount, bidOpts)
      });
      return true;
    }
  }

  // 10. ADMIN OVERVIEW
  if (pathname === '/api/admin/overview' && method === 'GET') {
    if (!user || user.role !== 'admin') {
      return sendJson(res, 403, { error: 'Admin access required.' }), true;
    }
    sendJson(res, 200, {
      metrics: {
        totalUsers: demoStore.users.length,
        totalRestaurants: demoStore.restaurants.length,
        pendingRestaurants: demoStore.restaurants.filter(r => r.approval_status === 'pending').length,
        totalOrders: demoStore.orders.length,
        totalOrderVolume: roundMoney(demoStore.orders.reduce((s, o) => s + Number(o.total || 0), 0)),
        totalBidRevenue: roundMoney(demoStore.bids.reduce((s, b) => s + Number(b.amount || 0), 0))
      },
      restaurants: demoStore.restaurants,
      users: demoStore.users.map(sanitizeDemoUser),
      reviews: demoStore.reviews,
      campaigns: demoStore.campaigns,
      bids: demoStore.bids,
      payments: demoStore.payments,
      auditLogs: demoStore.auditLogs
    });
    return true;
  }

  sendJson(res, 404, { error: 'Demo endpoint not found.' });
  return true;
}
