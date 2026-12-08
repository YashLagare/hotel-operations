/**
 * Priority-queued, sliding-window rate-limited HTTP client for the Hotel API.
 * Strictly honors the <= 5 req/sec limit (defaults to 4 req/sec with safe spacing).
 */
export class HotelApiClient {
  constructor({ apiBase, apiKey, maxRequestsPerSec = 4, onHotelTime = null, logger = console }) {
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.maxRequestsPerSec = Math.max(1, Math.min(4, Number(maxRequestsPerSec) || 4));
    this.onHotelTime = onHotelTime;
    this.logger = logger;

    this.queue = [];
    this.processing = false;
    this.requestTimestamps = [];
    this.stats = {
      totalRequests: 0,
      failedRequests: 0,
      retries: 0,
      lastError: null,
    };
  }

  /**
   * Enqueue an API request with priority ('high' | 'normal' | 'low').
   */
  request(method, path, body = undefined, { priority = 'normal', maxRetries = 3 } = {}) {
    return new Promise((resolve, reject) => {
      const priorityRank = priority === 'high' ? 0 : priority === 'normal' ? 1 : 2;
      const item = {
        method,
        path,
        body,
        priorityRank,
        maxRetries,
        attempt: 0,
        resolve,
        reject,
      };
      // Insert preserving priority order (FIFO within same priority)
      let inserted = false;
      for (let i = 0; i < this.queue.length; i++) {
        if (this.queue[i].priorityRank > priorityRank) {
          this.queue.splice(i, 0, item);
          inserted = true;
          break;
        }
      }
      if (!inserted) this.queue.push(item);
      this._drain();
    });
  }

  async _waitForRateSlot() {
    while (true) {
      const now = Date.now();
      // Keep timestamps within the last 1050ms for safety margin
      this.requestTimestamps = this.requestTimestamps.filter((ts) => now - ts < 1050);
      if (this.requestTimestamps.length < this.maxRequestsPerSec) {
        // Also ensure at least 180ms gap since the very last request to smooth bursts
        const last = this.requestTimestamps[this.requestTimestamps.length - 1];
        if (!last || now - last >= 180) {
          this.requestTimestamps.push(Date.now());
          return;
        }
        await sleep(180 - (now - last) + 5);
        continue;
      }
      const oldest = this.requestTimestamps[0];
      const waitMs = Math.max(50, 1050 - (now - oldest) + 15);
      await sleep(waitMs);
    }
  }

  async _drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        await this._waitForRateSlot();
        try {
          const result = await this._executeWithRetry(item);
          item.resolve(result);
        } catch (err) {
          item.reject(err);
        }
      }
    } finally {
      this.processing = false;
      if (this.queue.length > 0) {
        this._drain();
      }
    }
  }

  async _executeWithRetry(item) {
    const url = `${this.apiBase}${item.path.startsWith('/') ? '' : '/'}${item.path}`;
    while (true) {
      item.attempt++;
      this.stats.totalRequests++;
      const headers = {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
      };
      const fetchOpts = {
        method: item.method,
        headers,
      };
      if (item.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(item.body);
      }

      let response;
      let text;
      try {
        response = await fetch(url, fetchOpts);
        text = await response.text();
      } catch (networkErr) {
        this.stats.failedRequests++;
        this.stats.lastError = networkErr.message;
        if (item.attempt <= item.maxRetries) {
          this.stats.retries++;
          await sleep(400 * Math.pow(2, item.attempt - 1));
          continue;
        }
        throw networkErr;
      }

      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { raw: text };
        }
      }

      if (data && data.hotel_time && this.onHotelTime) {
        this.onHotelTime(data.hotel_time);
      }

      if (response.ok) {
        return data;
      }

      const status = response.status;
      const errMessage = data?.error || data?.message || text || `HTTP ${status}`;
      this.stats.failedRequests++;
      this.stats.lastError = `${status} ${item.method} ${item.path}: ${errMessage}`;

      // Retry on 429 or 5xx
      if ((status === 429 || status >= 500) && item.attempt <= item.maxRetries) {
        this.stats.retries++;
        const retryAfterHeader = response.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : 0;
        const backoffMs = Math.max(retryAfterMs || 0, 500 * Math.pow(2, item.attempt - 1));
        await sleep(backoffMs);
        continue;
      }

      const err = new Error(`Hotel API ${item.method} ${item.path} failed (${status}): ${errMessage}`);
      err.status = status;
      err.data = data;
      throw err;
    }
  }

  getStatus() {
    return this.request('GET', '/status', undefined, { priority: 'low' });
  }

  getRooms() {
    return this.request('GET', '/rooms', undefined, { priority: 'normal' });
  }

  getBookings() {
    return this.request('GET', '/bookings', undefined, { priority: 'low' });
  }

  getEvents(after = 0) {
    return this.request('GET', `/events?after=${encodeURIComponent(after)}`, undefined, { priority: 'normal' });
  }

  assignRoom(bookingId, room) {
    return this.request(
      'POST',
      '/assign',
      { booking_id: bookingId, room: Number(room) },
      { priority: 'high' }
    );
  }

  cleanRoom(room) {
    return this.request('POST', '/clean', { room: Number(room) }, { priority: 'high' });
  }

  repairRoom(room) {
    return this.request('POST', '/repair', { room: Number(room) }, { priority: 'high' });
  }

  replyMessage(messageId, text, topics, escalate) {
    return this.request(
      'POST',
      '/reply',
      {
        message_id: messageId,
        text,
        topics,
        escalate: Boolean(escalate),
      },
      { priority: 'high' }
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
