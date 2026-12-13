export type Model='flash';
export const modelLabel=(_model:Model)=>'ACE Music V1 Flash';
export function modelOf(value:unknown):Model|null{return value==='flash'?value:null;}
