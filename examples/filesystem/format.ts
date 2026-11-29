// SilicTS explicit, destructive first-time volume preparation. Project license not selected.
import { format } from '@silicts/fs/promises';

// Running this program erases EVERY file on the board's "flash" drive.
// Build and run it only when deliberately preparing or erasing that volume.
await format('flash');
console.log('Flash filesystem formatted. Replace this program with main.ts.');
