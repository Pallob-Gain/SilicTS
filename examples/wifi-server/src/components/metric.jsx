/** @jsxImportSource @silicts/ssr */
// SilicTS reusable HTML component. Project license not selected.
/** @param {{id:string,label:string,value:string,unit:string}} props */
export function Metric(props) {
	return <article class="metric"><p class="eyebrow">{props.label}</p><strong id={props.id}>{props.value}</strong><span>{props.unit}</span></article>;
}
