import { API_BASE, loadGameUniforms } from "../js/replay-data.js";
import { getJerseyColors } from "../js/replay-teams.js";

const NBA_GAME = {
	gameId: "0022600110",
	league: "nba",
	source: "lockervision",
	home: { teamId: 1610612743, edition: "Icon Edition", shirt: "#0a2240", ink: "#ffffff" },
	away: { teamId: 1610612740, edition: "Association Edition", shirt: "#ffffff", ink: "#000000" },
};
const WNBA_GAME = {
	gameId: "1022600001",
	league: "wnba",
	source: "lockervision",
	home: { teamId: 1611661313, edition: "Court Origins Edition", shirt: "#000000", ink: "#ffffff" },
	away: { teamId: 1611661323, edition: "Heroine Edition", shirt: "#ffffff", ink: "#000000" },
};

Deno.test("frontend matches LockerVision by game, league and both team identities before selecting colors", async () => {
	for (const [league, data, codes] of [["nba", NBA_GAME, ["DEN", "NOP"]], ["wnba", WNBA_GAME, ["NYL", "CON"]]]) {
		const game = {
			gameId: data.gameId,
			league,
			teams: [
				{ id: data.away.teamId, code: codes[1], home: false, league },
				{ id: data.home.teamId, code: codes[0], home: true, league },
			],
		};
		const uniforms = await loadGameUniforms(game, (url) => {
			const expected = `${API_BASE}/uniforms/${data.gameId}${
				league === "wnba" ? "?league=wnba" : ""
			}`;
			if (url !== expected) {
				throw new Error(`Wrong frontend uniform URL: ${url}`);
			}
			return Promise.resolve(Response.json(data));
		});
		if (!uniforms) {
			throw new Error("Available, matching uniforms were rejected");
		}
		for (const [index, team] of game.teams.entries()) {
			const uniform = uniforms[team.home ? "home" : "away"];
			const jersey = getJerseyColors(team, game.teams[1 - index], uniform);
			if (jersey.shirt !== uniform.shirt || jersey.trim !== jersey.ink) {
				throw new Error("LockerVision colors were replaced by schematic matchup colors");
			}
		}
	}
});

Deno.test("frontend preserves both existing jerseys on absent, failed, partial or mismatched LockerVision data", async () => {
	const game = {
		gameId: NBA_GAME.gameId,
		league: "nba",
		teams: [
			{ id: 1610612740, code: "NOP", home: false },
			{ id: 1610612743, code: "DEN", home: true },
		],
	};
	const valid = NBA_GAME;
	const invalid = [
		{ ...valid, gameId: "0022500110" },
		{ ...valid, league: "wnba" },
		{ ...valid, source: "other" },
		{ ...valid, home: valid.away, away: valid.home },
		{ ...valid, away: null },
		{ ...valid, away: { ...valid.away, shirt: "#fff" } },
		null,
	];
	const fetchers = [
		() => Promise.resolve(new Response(null, { status: 204 })),
		() => Promise.resolve(new Response("Unavailable", { status: 502 })),
		() => Promise.resolve(new Response("not JSON")),
		() => Promise.reject(new Error("Connection failed")),
		...invalid.map((body) => () => Promise.resolve(Response.json(body))),
	];
	const warn = console.warn;
	let warnings = 0;
	console.warn = () => warnings++;
	try {
		for (const fetchResponse of fetchers) {
			const uniforms = await loadGameUniforms(game, fetchResponse);
			if (uniforms !== null) {
				throw new Error("Unavailable or mismatched uniforms must reject the whole pair");
			}
			for (const [index, team] of game.teams.entries()) {
				const opponent = game.teams[1 - index];
				const actual = getJerseyColors(team, opponent, uniforms?.[team.home ? "home" : "away"]);
				if (JSON.stringify(actual) !== JSON.stringify(getJerseyColors(team, opponent))) {
					throw new Error("Optional uniform failure changed the existing fallback palette");
				}
			}
		}
		if (warnings !== fetchers.length - 1) {
			throw new Error("Failures must be logged; a normal no-data response needs no warning");
		}
	} finally {
		console.warn = warn;
	}
});
