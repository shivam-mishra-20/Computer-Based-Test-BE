import Redis from 'ioredis';
import dotenv from 'dotenv';

dotenv.config();

// Redis Configuration for Socket.IO adapter and caching
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

/**
 * Whether this process should use Redis at all.
 *
 * Set `REDIS_ENABLED=false` to run without it. Everything Redis backs here is
 * already optional by design — rate limiting degrades to an in-memory store,
 * the cache helpers return null, and Socket.IO runs without the cross-process
 * adapter (fine for a single worker). Turning it off is the honest option when
 * the configured instance is unreachable, instead of paying a 5-second command
 * timeout on every request that touches it.
 */
export const isRedisEnabled = String(process.env.REDIS_ENABLED ?? 'true').toLowerCase() !== 'false';

if (!isRedisEnabled) {
  console.warn(
    'ℹ️ REDIS_ENABLED=false — running without Redis. Rate limiting is per-process and caching is disabled.',
  );
}

// Publisher client for Socket.IO adapter
export const redisPublisher = new Redis(REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy: (times: number) => {
    const delay = Math.min(30_000, 250 * 2 ** Math.min(times - 1, 7));
    console.log(`[redis] pid=${process.pid} owner=socket-publisher retry=${times}, delay=${delay}ms`);
    return delay;
  },
  lazyConnect: false,
  reconnectOnError: (err) => {
    if (/max number of clients reached/i.test(err.message)) {
      console.error(`[redis] pid=${process.pid} owner=socket-publisher maxclients reached; reconnect disabled`);
      return false;
    }
    const targetError = 'READONLY';
    if (err.message.includes(targetError)) {
      return true; // Reconnect 
    }
    return 1;
  }
});

// Subscriber client for Socket.IO adapter (separate connection required)
export const redisSubscriber = redisPublisher.duplicate();

// General purpose Redis client for caching + rate limiting.
// commandTimeout ensures a stalled Redis can't hang the per-request rate-limit
// check (globalLimiter runs on every request). Paired with the limiters'
// passOnStoreError:true, a slow/broken Redis degrades OPEN instead of 500ing
// the whole API. Only this client is tuned — the pub/sub clients used by the
// Socket.IO adapter keep their defaults. (For TLS Redis, use a rediss:// URL —
// ioredis enables TLS automatically from the scheme.)
export const redisClient = redisPublisher.duplicate({
  commandTimeout: Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 5000,
  maxRetriesPerRequest: 3,
});

// Connection event handlers
redisPublisher.on('connect', () => console.log(`✅ Redis Publisher connected (pid=${process.pid}, owner=socket-publisher)`));
redisPublisher.on('error', (err) => console.error('❌ Redis Publisher error:', err));

redisSubscriber.on('connect', () => console.log(`✅ Redis Subscriber connected (pid=${process.pid}, owner=socket-subscriber)`));
redisSubscriber.on('error', (err) => console.error('❌ Redis Subscriber error:', err));

redisClient.on('connect', () => console.log(`✅ Redis Client connected (pid=${process.pid}, owner=general-client)`));
redisClient.on('error', (err) => console.error('❌ Redis Client error:', err));

// Graceful shutdown
export const closeRedis = async () => {
  await Promise.all([
    redisPublisher.quit(),
    redisSubscriber.quit(),
    redisClient.quit(),
  ]);
  console.log('Redis connections closed');
};

/**
 * The key namespace of this process's realm. Empty for the existing system, so
 * its keys are exactly what they always were; the platform runtime sets its own
 * (core/realm/realm.ts), because both share one Redis and a response cached
 * for `/api/schedule/teachers` by one system must never be served by the other.
 */
export const REDIS_KEY_NAMESPACE = (process.env.REDIS_KEY_NAMESPACE || '').trim();
const namespaced = (key: string): string => `${REDIS_KEY_NAMESPACE}${key}`;

// Cache helper functions
export const cacheService = {
  /**
   * Get cached value with automatic JSON parsing
   */
  async get<T>(key: string): Promise<T | null> {
    try {
      const value = await redisClient.get(namespaced(key));
      return value ? JSON.parse(value) : null;
    } catch (error) {
      console.error(`Cache GET error for key ${key}:`, error);
      return null;
    }
  },

  /**
   * Set cache with TTL (in seconds)
   */
  async set(key: string, value: any, ttl: number = 300): Promise<void> {
    try {
      await redisClient.setex(namespaced(key), ttl, JSON.stringify(value));
    } catch (error) {
      console.error(`Cache SET error for key ${key}:`, error);
    }
  },

  /**
   * Delete cache key
   */
  async del(key: string): Promise<void> {
    try {
      await redisClient.del(namespaced(key));
    } catch (error) {
      console.error(`Cache DEL error for key ${key}:`, error);
    }
  },

  /**
   * Delete all keys matching pattern
   */
  async delPattern(pattern: string): Promise<void> {
    try {
      // KEYS returns full key names, which are deleted as they are.
      const keys = await redisClient.keys(namespaced(pattern));
      if (keys.length > 0) {
        await redisClient.del(...keys);
      }
    } catch (error) {
      console.error(`Cache DEL pattern error for ${pattern}:`, error);
    }
  },

  /**
   * Check if key exists
   */
  async exists(key: string): Promise<boolean> {
    try {
      return (await redisClient.exists(namespaced(key))) === 1;
    } catch (error) {
      console.error(`Cache EXISTS error for key ${key}:`, error);
      return false;
    }
  },
};

export default redisClient;
