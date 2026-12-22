// SilicTS reference partition table fixture. Project license not selected.
import { firmwareFlashLayout } from '../tools/firmware-layout.mjs';

export function partitionTable(layoutName) {
	const layout=firmwareFlashLayout(layoutName),bytes=Buffer.alloc(128);
	const entries=[['nvs',1,2,0x9000,0x6000],['phy_init',1,1,0xf000,0x1000],
		['factory',0,0,layout.applicationOffset,layout.applicationBytes],['uvm_assets',1,0x40,layout.assetsOffset,layout.assetsBytes]];
	for(let index=0;index<entries.length;index++){
		const [name,type,subtype,offset,size]=entries[index],at=index*32;
		bytes.writeUInt16LE(0x50aa,at);bytes[at+2]=type;bytes[at+3]=subtype;
		bytes.writeUInt32LE(offset,at+4);bytes.writeUInt32LE(size,at+8);bytes.write(name,at+12,'ascii');
	}
	return bytes;
}
