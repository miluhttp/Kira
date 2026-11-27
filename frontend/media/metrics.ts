export interface Metrics {
  bitrate: number | null;
  rtt: number | null;
  loss: number | null;
  resolution: string | null;
  route: 'direct' | 'turn' | null;
}

interface Report {
  id: string;
  type: string;
  timestamp?: number;
  kind?: string;
  bytesReceived?: number;
  bytesSent?: number;
  packetsReceived?: number;
  packetsSent?: number;
  packetsLost?: number;
  localId?: string;
  frameWidth?: number;
  frameHeight?: number;
  selectedCandidatePairId?: string;
  currentRoundTripTime?: number;
  availableOutgoingBitrate?: number;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
}
interface Sample { timestamp: number; bytes: number; packets?: number; lost?: number }

export function readMetrics(report: Report[], host: boolean, previous = new Map<string, Sample>()) {
  const metrics: Metrics = { bitrate: null, rtt: null, loss: null, resolution: null, route: null };
  const samples = new Map<string, Sample>();
  const byId = new Map(report.map((record) => [record.id, record]));
  const transport = report.find((record) => record.type === 'transport' && record.selectedCandidatePairId);
  const pair = byId.get(transport?.selectedCandidatePairId ?? '');
  if (pair) {
    if (pair.currentRoundTripTime !== undefined) metrics.rtt = Math.round(pair.currentRoundTripTime * 1000);
    metrics.route = [pair.localCandidateId, pair.remoteCandidateId].some((id) => byId.get(id ?? '')?.candidateType === 'relay') ? 'turn' : 'direct';
  }

  let packets = 0;
  let lost = 0;
  for (const record of report.filter((entry) => entry.type === (host ? 'outbound-rtp' : 'inbound-rtp'))) {
    const bytes = host ? record.bytesSent : record.bytesReceived;
    if (bytes === undefined || record.timestamp === undefined) continue;
    const remote = host ? report.find((entry) => entry.type === 'remote-inbound-rtp' && entry.localId === record.id) : record;
    const sample: Sample = {
      bytes, timestamp: record.timestamp,
      packets: host ? record.packetsSent : record.packetsReceived,
      lost: remote?.packetsLost,
    };
    samples.set(record.id, sample);
    const before = previous.get(record.id);
    const elapsed = sample.timestamp - (before?.timestamp ?? sample.timestamp);
    if (before && elapsed > 0 && sample.bytes >= before.bytes) {
      metrics.bitrate = (metrics.bitrate ?? 0) + (sample.bytes - before.bytes) * 8 / elapsed;
      if (sample.packets !== undefined && before.packets !== undefined
        && sample.lost !== undefined && before.lost !== undefined && sample.packets >= before.packets) {
        packets += sample.packets - before.packets;
        lost += Math.max(0, sample.lost - before.lost);
      }
    }
    if (record.kind === 'video' && record.frameWidth && record.frameHeight) {
      metrics.resolution = record.frameWidth + ' × ' + record.frameHeight;
    }
  }
  const total = host ? packets : packets + lost;
  if (total > 0) metrics.loss = Math.min(100, 100 * lost / total);
  if (metrics.bitrate !== null) metrics.bitrate = Math.round(metrics.bitrate);
  return { metrics, samples, availableOutgoingBitrate: pair?.availableOutgoingBitrate ?? null };
}
