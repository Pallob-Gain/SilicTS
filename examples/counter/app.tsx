// SilicTS prototype application. Project license not yet selected.
import { View, Text, Button, state } from "@silicts/ui";

export function App() {
	const count = state(0);
	return (
		<View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#101820", padding: 16, gap: 8 }}>
			<Text style={{ fontSize: 32, color: "#eaf2f7" }}>Counter: {count.value}</Text>
			<Text style={{ fontSize: 18, color: "#93b5c6" }}>Double: {count.value * 2}</Text>
			<Button onClick={() => count.value++}>Increase</Button>
			<Button onClick={() => count.value--}>Decrease</Button>
			<Button onClick={() => count.value = 0}>Reset</Button>
		</View>
	);
}
