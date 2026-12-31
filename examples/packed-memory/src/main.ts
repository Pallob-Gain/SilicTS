// SilicTS packed numeric storage. Project license not yet selected.
function packedCounters(): void {
    const counters = new PackedArray<u64>([u64("9007199254740993"), u64(2)]);
    console.log(
        "packed bytes",
        counters.byteLength,
        counters.BYTES_PER_ELEMENT,
    );
    console.log("exact total", counters[0] + counters[1]);

    const alias = counters.subarray(0, 1);
    alias[0]++;
    console.log("shared view", counters[0]);
    const copy = counters.slice();
    copy[0] = u64(0);
    console.log("independent copy", counters[0], copy[0]);
}

function packetFields(): void {
    const packet = Buffer.alloc(16);
    packet.writeUInt64LE(u64("9007199254740994"), 0);
    packet.writeInt64BE(i64("-9223372036854775808"), 8);
    console.log("wire bytes", packet.toString("hex"));
    console.log("wire values", packet.readUInt64LE(0), packet.readInt64BE(8));
}

function floatSamples(): void {
    const samples = new PackedArray<f32>([0.25, 0.5, 0.75]);
    samples[1] *= f32(2);
    console.log("f32 samples", samples.join(","), samples.byteLength);
}
packedCounters();
packetFields();
floatSamples();
console.log("Packed memory example complete");
