// SilicTS SNTP client (RFC 4330): one bounded time query over UDP. Project
// license not selected.
// Boards start in 1970, and TLS needs the calendar date to check certificates.
// `sync` asks an NTP server once and hands the answer to @silicts/tls. The
// answer is as trustworthy as the network path to the server: SNTP has no
// authentication, so a peer that can forge UDP replies can set the clock.
import { bind } from '../udp/index';
import type { Datagram } from '../udp/index';
import { lookup } from '../net/index';
// The native call alone: importing @silicts/tls would link its socket classes.
import { tlsSetTime } from '../net/native';
import { timer } from '../system/index';
import { remainingMilliseconds } from '../system/deadline';

export interface QueryOptions<T extends NativeNumeric = int> {
	/** Server UDP port, 1..65535; default 123. */
	port?: int;
	/** Requests sent before giving up, 1..8; default 3. */
	attempts?: int;
	/** Wait for each reply, 1..60000 whole milliseconds; default 2000. */
	timeoutMs?: T;
}

/** Seconds from the NTP epoch (1900) to the Unix epoch (1970). */
const UNIX_EPOCH = 2208988800;
/** 1 January 2020 in Unix milliseconds: TLS refuses to run with an earlier clock. */
export const EARLIEST_TIME = 1577836800000;
/** 1 January 2100 in Unix milliseconds, the end of the range TLS accepts. */
const LATEST_TIME = 4102444800000;

/** True once the calendar clock is late enough for certificate checks. */
export function clockIsSet(): boolean {
	const now = Date.now();
	return now >= EARLIEST_TIME && now < LATEST_TIME;
}

function bounded(value: int, minimum: int, maximum: int, message: string): int {
	if (!Number.isFinite(value) || value < minimum || value > maximum) throw new Error(message);
	return value;
}

/**
 * Ask `server` (a hostname or IPv4 address) for the time; returns Unix
 * milliseconds without changing any clock. Each request carries a random
 * transmit time, which a genuine reply echoes as its originate time, so a late
 * reply to an earlier request is never taken for the answer.
 */
export async function query<T extends NativeNumeric = int>(server: string, options: QueryOptions<T> = {}): Promise<i64> {
	const port = u16(bounded(options.port ?? 123, 1, 65535, 'Invalid SNTP port'));
	const attempts = bounded(options.attempts ?? 3, 1, 8, 'SNTP attempts must be 1..8');
	// Validate at the caller's width so fractional or oversized waits cannot narrow to a valid timeout.
	const wait = options.timeoutMs;
	const timeoutMs = wait === undefined ? 2000 : int.tryFrom(wait);
	if (timeoutMs === undefined || timeoutMs < 1 || timeoutMs > 60000) throw new Error('SNTP timeout must be 1..60000 milliseconds');
	const { address } = await lookup(server, { timeoutMs: 5000 });
	const socket = await bind({ port: 0 });
	try {
		const request = Buffer.alloc(48);
		let seed = 1 + Math.floor(timer.getMicroseconds() % 2147483646);
		for (let attempt = 0; attempt < attempts; attempt++) {
			// Version 4, client mode.
			request[0] = 0x23;
			for (let index = 40; index < 48; index++) {
				seed = (seed * 16807) % 2147483647;
				request[index] = seed & 255;
			}
			await socket.send(request, { address, port }, timeoutMs);
			const deadline = timer.getMicroseconds() + timeoutMs * 1000;
			while (true) {
				const left = remainingMilliseconds(deadline);
				if (left <= 0) break;
				let packet: Datagram | null = null;
				try {
					packet = await socket.receive(68, left);
				} catch (error) {
					break;
				}
				const time = answer(packet, request, address, port);
				if (time > 0) return time;
			}
		}
		throw new Error('No SNTP time from ' + server);
	} finally {
		await socket.close();
	}
}

/** Query `server` and set the TLS verification clock (the calendar clock on boards); returns Unix milliseconds. */
export async function sync<T extends NativeNumeric = int>(server: string, options: QueryOptions<T> = {}): Promise<i64> {
	const time = await query<T>(server, options);
	await tlsSetTime(time);
	return time;
}

/** Unix milliseconds from a server reply to `request`, or 0 when it is not one. */
function answer(packet: Datagram, request: Buffer, address: string, port: u16): i64 {
	const data = packet.data;
	if (packet.address !== address || packet.port !== port || packet.truncated || data.length < 48) return 0;
	// Server mode; stratum 0 is a refusal ("kiss of death") and 16 means unsynchronized.
	if ((data[0] & 7) !== 4 || data[1] === 0 || data[1] > 15) return 0;
	for (let index = 0; index < 8; index++) {
		if (data[24 + index] !== request[40 + index]) return 0;
	}
	// NTP seconds wrap in February 2036; a small count belongs to the next era.
	const raw = i64(data.readUInt32BE(40));
	const seconds = raw < UNIX_EPOCH ? raw + 4294967296 : raw;
	// A fractional second is in units of 2^-32. Widen before multiplying
	// and divide an exact multiple so both numeric models truncate equally.
	const scaled = i64(data.readUInt32BE(44)) * 1000;
	const milliseconds = (scaled - scaled % 4294967296) / 4294967296;
	const time = (seconds - UNIX_EPOCH) * 1000 + milliseconds;
	return time >= EARLIEST_TIME && time < LATEST_TIME ? time : 0;
}
