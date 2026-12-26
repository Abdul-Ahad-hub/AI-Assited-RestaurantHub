import http from 'node:http';
import assert from 'node:assert';
import { handleApiRequest } from '../server/api.ts';
import { getMinNextBid } from '../server/bidding.ts';
import { getDb } from '../server/db.ts';
import { SEED_USER_IDS, SEED_RESTAURANT_IDS } from '../server/seed.ts';

function assertZeroSeedRows(label: string) {
  const db = getDb();
  const userIds = Array.from(SEED_USER_IDS);
  const restIds = Array.from(SEED_RESTAURANT_IDS);
  const uPlaceholders = userIds.map(() => '?').join(',');
  const rPlaceholders = restIds.map(() => '?').join(',');

  const seedUsers = (db.prepare(`SELECT COUNT(*) as c FROM users WHERE id IN (${uPlaceholders})`).get(...userIds) as { c: number }).c;
  const seedRests = (db.prepare(`SELECT COUNT(*) as c FROM restaurants WHERE id IN (${rPlaceholders})`).get(...restIds) as { c: number }).c;
  const seedFoods = (db.prepare(`SELECT COUNT(*) as c FROM food_items WHERE restaurant_id IN (${rPlaceholders})`).get(...restIds) as { c: number }).c;
  const seedOrders = (db.prepare(`SELECT COUNT(*) as c FROM orders WHERE restaurant_id IN (${rPlaceholders})`).get(...restIds) as { c: number }).c;
  const seedBids = (db.prepare(`SELECT COUNT(*) as c FROM bids WHERE restaurant_id IN (${rPlaceholders})`).get(...restIds) as { c: number }).c;
  const demoAiLogs = (db.prepare(`SELECT COUNT(*) as c FROM ai_logs WHERE user_id IN (${uPlaceholders})`).get(...userIds) as { c: number }).c;

  assert.strictEqual(seedUsers, 0, `${label}: real DB must have 0 seeded users (found ${seedUsers})`);
  assert.strictEqual(seedRests, 0, `${label}: real DB must have 0 seeded restaurants (found ${seedRests})`);
  assert.strictEqual(seedFoods, 0, `${label}: real DB must have 0 seeded food_items (found ${seedFoods})`);
  assert.strictEqual(seedOrders, 0, `${label}: real DB must have 0 seeded orders (found ${seedOrders})`);
  assert.strictEqual(seedBids, 0, `${label}: real DB must have 0 seeded bids (found ${seedBids})`);
  assert.strictEqual(demoAiLogs, 0, `${label}: real DB must have 0 demo ai_logs (found ${demoAiLogs})`);
}

async function runVerification() {
  const server = http.createServer(async (req, res) => {
    const handled = await handleApiRequest(req, res);
    if (!handled) {
      res.statusCode = 404;
      res.end('Not found');
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function callApi(path: string, options: RequestInit = {}, token = '') {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((options.headers as Record<string, string>) || {})
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
    const data = await res.json();
    return { status: res.status, data };
  }

  let realUserId: string | null = null;

  try {
    console.log('0. Verifying Pre-Test Real DB Purity (Zero Dummy Data in SQLite)...');
    assertZeroSeedRows('Pre-test');
    const anonHomeRes = await callApi('/api/discovery/home?city=Karachi');
    assert.strictEqual(anonHomeRes.status, 200);
    assert.ok(
      !anonHomeRes.data.topRated.some((r: any) => SEED_RESTAURANT_IDS.has(r.id)),
      'Unauthenticated real discovery must not return seeded dummy restaurants'
    );
    assert.strictEqual(anonHomeRes.data.topRated.length, 0, 'Unauthenticated real discovery must return 0 dummy restaurants');
    console.log('   ✓ Real DB verified 100% free of dummy/seed data');

    console.log('4. Testing Demo Sandbox Logins (Customer, Owner A, Owner B, Admin)...');
    const custLogin = await callApi('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'customer@restauranthub.com', password: 'Password123!' })
    });
    assert.strictEqual(custLogin.status, 200);
    const custToken = custLogin.data.token;
    assert.ok(String(custToken).startsWith('demo_'), 'Demo customer login must return demo_ token');

    const ownerALogin = await callApi('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'owner@abdulahadkitchen.com', password: 'Password123!' })
    });
    assert.strictEqual(ownerALogin.status, 200);
    const ownerAToken = ownerALogin.data.token;
    assert.ok(String(ownerAToken).startsWith('demo_'), 'Demo owner A login must return demo_ token');

    const ownerBLogin = await callApi('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'owner@zaffran.com', password: 'Password123!' })
    });
    assert.strictEqual(ownerBLogin.status, 200);
    const ownerBToken = ownerBLogin.data.token;
    assert.ok(String(ownerBToken).startsWith('demo_'), 'Demo owner B login must return demo_ token');

    const adminLogin = await callApi('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin@restauranthub.com', password: 'Password123!' })
    });
    assert.strictEqual(adminLogin.status, 200);
    const adminToken = adminLogin.data.token;
    assert.ok(String(adminToken).startsWith('demo_'), 'Demo admin login must return demo_ token');
    console.log('   ✓ All 4 role sessions authenticated via in-memory demo_ tokens');

    console.log('1. Testing Homepage & Restaurant Discovery (Bidding-First Ranking & Role Separation)...');
    const homeRes = await callApi('/api/discovery/home?city=Karachi', {}, custToken);
    assert.strictEqual(homeRes.status, 200);
    assert.ok(homeRes.data.topRated.length > 0, 'Should return topRated demo restaurants');
    assert.ok(homeRes.data.trendingFood.length > 0, 'Should return trendingFood');
    assert.strictEqual(homeRes.data.topRated[0].active_bid_amount, undefined, 'Must not leak bid dollar amounts to customers');
    assert.strictEqual(homeRes.data.biddingOverview, undefined, 'Bidding overview must not be exposed to customers');
    assert.strictEqual(homeRes.data.topRated[0].bid_rank, 1, 'Top ranked restaurant must have rank #1');
    console.log('   ✓ Homepage discovery, 1-per-row rank #1, & strict customer role separation verified');

    console.log('2. Testing Search & Independent Food Discovery...');
    const searchRes = await callApi('/api/restaurants?q=biryani&city=Karachi', {}, custToken);
    assert.strictEqual(searchRes.status, 200);
    assert.ok(searchRes.data.restaurants.some((r: any) => r.name.includes("Abdul Ahad's Kitchen")));
    const foodRes = await callApi('/api/foods?q=burger', {}, custToken);
    assert.strictEqual(foodRes.status, 200);
    assert.ok(foodRes.data.foods.length > 0, 'Should find burger dishes');
    const cheapFoodRes = await callApi('/api/foods?sortBy=price_low', {}, custToken);
    assert.strictEqual(cheapFoodRes.status, 200);
    assert.ok(cheapFoodRes.data.foods.length >= 2, 'Should return multiple food items');
    const firstPrice = Number(cheapFoodRes.data.foods[0].discounted_price ?? cheapFoodRes.data.foods[0].price);
    const lastPrice = Number(
      cheapFoodRes.data.foods[cheapFoodRes.data.foods.length - 1].discounted_price ??
        cheapFoodRes.data.foods[cheapFoodRes.data.foods.length - 1].price
    );
    assert.ok(firstPrice <= lastPrice, 'Foods sorted by price_low must be ascending by effective price');
    console.log('   ✓ Restaurant search & dish-level food discovery (lowest price first) verified');

    console.log('3. Testing AI Customer Discovery...');
    const aiCustLogin = await callApi('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'customer@restauranthub.com', password: 'Password123!' })
    });
    const aiCustToken = aiCustLogin.data.token;
    const aiDisc = await callApi(
      '/api/ai/discovery',
      {
        method: 'POST',
        body: JSON.stringify({ query: 'Find the best biryani nearby', city: 'Karachi' })
      },
      aiCustToken
    );
    assert.strictEqual(aiDisc.status, 200);
    assert.ok(aiDisc.data.answer && aiDisc.data.restaurants.length > 0);
    console.log('   ✓ AI Customer Discovery verified');

    console.log('5. Testing RBAC & Restaurant Tenant Isolation...');
    // Customer trying to access Owner dashboard -> 403
    const custTryOwner = await callApi('/api/owner/restaurants/rest_abdul_ahad/dashboard', {}, custToken);
    assert.strictEqual(custTryOwner.status, 403, 'Customer must be blocked from owner dashboard');

    // Owner B (Zaffran) trying to access Owner A (Abdul Ahad Kitchen) private dashboard -> 403
    const ownerBTryOwnerA = await callApi('/api/owner/restaurants/rest_abdul_ahad/dashboard', {}, ownerBToken);
    assert.strictEqual(ownerBTryOwnerA.status, 403, 'Owner B must be blocked from Owner A tenant data');

    // Owner A accessing own dashboard -> 200
    const ownerADash = await callApi('/api/owner/restaurants/rest_abdul_ahad/dashboard', {}, ownerAToken);
    assert.strictEqual(ownerADash.status, 200);
    console.log('   ✓ RBAC & strict restaurant tenant isolation verified');

    console.log('6. Testing Server-Side Order Price Calculation (Ignoring Client Price Manipulation)...');
    // Seekh Kebab (food_aa_1) costs $12.99 in DB. Let's send fake client price $0.01 and verify server charges real $12.99!
    const orderRes = await callApi(
      '/api/orders',
      {
        method: 'POST',
        body: JSON.stringify({
          restaurantId: 'rest_abdul_ahad',
          items: [{ foodItemId: 'food_aa_1', name: 'Seekh Kebab', quantity: 2, price: 0.01 }],
          address: 'House 42, Street 10, DHA Phase 5, Karachi',
          phone: '+92 345 2223344',
          orderType: 'delivery',
          source: 'web'
        })
      },
      custToken
    );
    assert.strictEqual(orderRes.status, 201);
    assert.strictEqual(orderRes.data.order.subtotal, 25.98, 'Server must compute 2 * $12.99 = $25.98');
    console.log('   ✓ Server-side order price calculation & anti-tampering verified');

    console.log('7. Testing AI Menu Drafting & Owner Confirmation Flow...');
    const draftRes = await callApi(
      '/api/owner/restaurants/rest_abdul_ahad/ai-menu-draft',
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'Add a Tandoori Platter section. Chicken Malai Tikka costs 13.50 and Reshmi Kebab costs 14.00.'
        })
      },
      ownerAToken
    );
    assert.strictEqual(draftRes.status, 200);
    assert.ok(draftRes.data.items.length >= 2, 'Should extract at least 2 draft items');
    console.log('   ✓ AI Menu Architect structured draft extraction verified');

    console.log('8. Testing Atomic Paid Ranking & Scaling Bid Steps...');
    assert.strictEqual(getMinNextBid(0), 0.1, 'Opening bid can be just cents');
    assert.strictEqual(getMinNextBid(0.1), 0.11, 'Tiny bids rise by a cent');
    assert.strictEqual(getMinNextBid(1), 1.05, 'Step grows gradually with the bid');
    assert.strictEqual(getMinNextBid(45), 47.25, 'Larger bids need proportionally larger raises');

    const currentLeading = ownerADash.data.biddingStatus.currentLeadingBid;
    const minNext = ownerADash.data.biddingStatus.minNextEligibleBid;
    assert.strictEqual(minNext, getMinNextBid(currentLeading), 'Next eligible bid must follow the scaling rule');

    // Bidding is for restaurants only: anonymous and customer requests must be rejected
    const anonBid = await callApi('/api/bidding/public-bid', {
      method: 'POST',
      body: JSON.stringify({ restaurantId: 'rest_zaffran', amount: minNext })
    });
    assert.strictEqual(anonBid.status, 401, 'Anonymous users cannot bid');
    const custBid = await callApi(
      '/api/bidding/public-bid',
      { method: 'POST', body: JSON.stringify({ restaurantId: 'rest_zaffran', amount: minNext }) },
      custToken
    );
    assert.strictEqual(custBid.status, 403, 'Customers cannot bid');

    // Try placing an invalid bid (one cent above the leader, below the required step) -> must fail with 400
    const lowBid = await callApi(
      '/api/owner/restaurants/rest_zaffran/bids',
      {
        method: 'POST',
        body: JSON.stringify({ amount: currentLeading + 0.01, notes: 'Too low increment test' })
      },
      ownerBToken
    );
    assert.strictEqual(lowBid.status, 400, 'Bid below the required step must be rejected');

    // Place valid qualifying bid -> must succeed with 201
    const validBid = await callApi(
      '/api/owner/restaurants/rest_zaffran/bids',
      {
        method: 'POST',
        body: JSON.stringify({ amount: minNext, notes: 'Qualifying Bid' })
      },
      ownerBToken
    );
    assert.strictEqual(validBid.status, 201);
    console.log('   ✓ Atomic bidding, scaling steps & restaurant only access verified');

    console.log('9. Testing Admin Console Overview...');
    const adminRes = await callApi('/api/admin/overview', {}, adminToken);
    assert.strictEqual(adminRes.status, 200);
    assert.ok(adminRes.data.users.length >= 6);
    assert.ok(adminRes.data.restaurants.length >= 8);
    console.log('   ✓ Admin Console overview & governance endpoints verified');

    console.log('10. Testing Dummy AI 5-Message Rate Limit vs Real Signed-In User...');
    for (let i = 1; i <= 5; i++) {
      const r = await callApi(
        '/api/ai/discovery',
        { method: 'POST', body: JSON.stringify({ query: `Best biryani query ${i}`, city: 'Karachi' }) },
        custToken
      );
      assert.strictEqual(r.status, 200, `Dummy AI message #${i} should succeed`);
      assert.strictEqual(r.data.demoAiUsage?.remaining, 5 - i, `Remaining should be ${5 - i}`);
    }
    const sixthDummy = await callApi(
      '/api/ai/discovery',
      { method: 'POST', body: JSON.stringify({ query: '6th message should prompt sign in', city: 'Karachi' }) },
      custToken
    );
    assert.strictEqual(sixthDummy.status, 429, '6th dummy AI message must be rate-limited with 429');
    assert.strictEqual(sixthDummy.data.code, 'DEMO_AI_LIMIT_REACHED');
    assert.strictEqual(sixthDummy.data.requiresSignIn, true);

    const uniqueEmail = `real_ai_test_${Date.now()}@example.com`;
    const realReg = await callApi('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Real AI Tester',
        email: uniqueEmail,
        password: 'Password123!',
        role: 'customer',
        city: 'Karachi'
      })
    });
    assert.strictEqual(realReg.status, 201);
    realUserId = realReg.data.user?.id || null;
    const realToken = realReg.data.token;
    for (let i = 1; i <= 6; i++) {
      const r = await callApi(
        '/api/ai/discovery',
        { method: 'POST', body: JSON.stringify({ query: `Real user AI query ${i}`, city: 'Karachi' }) },
        realToken
      );
      assert.strictEqual(r.status, 200, `Real user AI message #${i} must not hit dummy cap`);
      assert.strictEqual(r.data.demoAiUsage, undefined);
    }
    console.log('   ✓ Dummy 5-message AI limit (429 + sign-in prompt) & real user bypass verified');

    console.log('11. Testing Voice Command Intents (Greeting, Discovery, Order, Form Fill)...');
    const voiceLogin = await callApi('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'customer@restauranthub.com', password: 'Password123!' })
    });
    const voiceDemoToken = voiceLogin.data.token;

    const greetRes = await callApi(
      '/api/ai/voice-command',
      { method: 'POST', body: JSON.stringify({ transcript: 'Hello', city: 'Karachi' }) },
      voiceDemoToken
    );
    assert.strictEqual(greetRes.status, 200);
    assert.strictEqual(greetRes.data.action, 'reply', 'Greeting should return reply action');
    assert.ok(greetRes.data.spokenReply && greetRes.data.spokenReply.length > 0);

    const voiceSearchRes = await callApi(
      '/api/ai/voice-command',
      { method: 'POST', body: JSON.stringify({ transcript: 'Find biryani', city: 'Karachi' }) },
      voiceDemoToken
    );
    assert.strictEqual(voiceSearchRes.status, 200);
    assert.strictEqual(voiceSearchRes.data.action, 'search', 'Discovery should return search action');
    assert.ok(voiceSearchRes.data.searchData?.restaurants?.length > 0);

    const voiceOrderRes = await callApi(
      '/api/ai/voice-command',
      {
        method: 'POST',
        body: JSON.stringify({
          transcript: 'Order 2 Chicken Biryani',
          city: 'Karachi',
          restaurantId: 'rest_abdul_ahad',
          userAddress: 'House 14, Street 5, DHA Phase 6, Karachi',
          userPhone: '+92 300 1234567'
        })
      },
      voiceDemoToken
    );
    assert.strictEqual(voiceOrderRes.status, 200);
    assert.strictEqual(voiceOrderRes.data.action, 'order', 'Order intent should return order action');
    assert.strictEqual(voiceOrderRes.data.orderData.items[0].name, 'Chicken Biryani');
    assert.strictEqual(voiceOrderRes.data.orderData.items[0].quantity, 2);

    const voiceFormRes = await callApi(
      '/api/ai/voice-command',
      {
        method: 'POST',
        body: JSON.stringify({
          transcript: 'My address is House 14 DHA Phase 6, phone +92 300 1234567, promo code ROYAL15',
          formType: 'checkout',
          city: 'Karachi'
        })
      },
      voiceDemoToken
    );
    assert.strictEqual(voiceFormRes.status, 200);
    assert.strictEqual(voiceFormRes.data.action, 'form_fill', 'Form fill should return form_fill action');
    assert.ok(voiceFormRes.data.fields?.phone, 'Should extract phone field');
    assert.strictEqual(voiceFormRes.data.fields?.offerCode, 'ROYAL15', 'Should extract offerCode ROYAL15');
    console.log('   ✓ Voice command greeting, discovery, order & form fill verified');

    console.log('12. Testing Heavy-Load Concurrency (80 Parallel Requests)...');
    const paths = [
      { path: '/api/discovery/home?city=Karachi', token: custToken },
      { path: '/api/discovery/home?city=Karachi', token: '' },
      { path: '/api/restaurants?city=Karachi', token: custToken },
      { path: '/api/foods?sortBy=price_low', token: custToken }
    ];
    const burst = Array.from({ length: 80 }, (_, idx) => {
      const target = paths[idx % paths.length];
      return callApi(target.path, {}, target.token);
    });
    const burstResults = await Promise.all(burst);
    const non200 = burstResults.filter(r => r.status !== 200);
    assert.strictEqual(non200.length, 0, `Expected 80/80 HTTP 200 responses, got ${non200.length} failures`);
    console.log('   ✓ Heavy-load 80-request parallel burst passed (80/80 HTTP 200)');

    console.log('13. Verifying Post-Workflow Real DB Purity (Zero Demo Leakage)...');
    assertZeroSeedRows('Post-workflow');
    console.log('   ✓ Real DB remained 100% free of demo data & demo ai_logs');

    console.log('\nALL 13 END-TO-END WORKFLOW SUITES PASSED SUCCESSFULLY!');
  } finally {
    if (realUserId) {
      try {
        const db = getDb();
        db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(realUserId);
        db.prepare(`DELETE FROM ai_logs WHERE user_id = ?`).run(realUserId);
        db.prepare(`DELETE FROM audit_logs WHERE actor_user_id = ?`).run(realUserId);
        db.prepare(`DELETE FROM users WHERE id = ?`).run(realUserId);
      } catch {}
    }
    server.close();
  }
}

runVerification().catch(err => {
  console.error('Verification failed:', err);
  process.exit(1);
});
