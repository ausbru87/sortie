import { env } from '$env/dynamic/private';
import { resolve } from 'node:path';

export const config = {
	databasePath: env.DATABASE_PATH || resolve(process.cwd(), 'data', 'sortie.db'),
	hangarUrl: env.HANGAR_URL || ''
};
