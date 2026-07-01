import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const ENDPOINT = __ENV.ENDPOINT || '/fs/async';
const SIZE = __ENV.SIZE || 'medium';
const VUS = Number(__ENV.VUS || 50);
const DURATION = __ENV.DURATION || '30s';

export const options = {
  scenarios: {
    load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '10s', target: VUS },
        { duration: DURATION, target: VUS },
        { duration: '10s', target: 0 },
      ],
    },
  },
  tags: { testid: __ENV.TESTID || `fs${ENDPOINT.replace(/\//g, '_')}_${SIZE}` },
};

export default function () {
  const res = http.get(`${BASE}${ENDPOINT}?size=${SIZE}`);
  check(res, { 'status is 200': (r) => r.status === 200 });
}
