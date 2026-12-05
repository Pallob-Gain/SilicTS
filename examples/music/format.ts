// SilicTS explicit, destructive first-time volume preparation for the music
// demo. Running this program erases EVERY file on the board's "flash" drive.
// Build it to the same output path as main.tsx so the simulator reuses the
// same private storage directory. Project license not selected.
import { format } from '@silicts/fs/promises';

await format('flash');
console.log('Flash filesystem formatted. Rebuild main.tsx and add /music/*.wav tracks.');
