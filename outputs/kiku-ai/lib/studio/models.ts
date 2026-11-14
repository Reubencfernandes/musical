/**
 * The generation models the studio offers, and which jobs each can do.
 * YuE2-Turbo and ACE-Step 1.5 run on Kiku's private Modal GPUs. YuE2-Turbo plays
 * scores: it covers a stretch from the melody and chords SheetSage2 reads out of
 * it, but cannot edit a stretch in place. ACE-Step 1.5 edits audio directly.
 * ACE-Step 1 runs on the user's own Hugging Face GPU allowance and is kept only
 * for the one thing Modal cannot do: ACE-Step 1.5 rewrites 3 to 90 seconds at a
 * time, ACE-Step 1 anything from 1 second to 4 minutes. Stem splitting is Demucs
 * whatever is picked.
 */
export type Model='yue2'|'ace15'|'ace1';
export type Task='restyle'|'rewrite'|'extend'|'part'|'instrumental'|'song'|'cover';

export const MODELS:{id:Model;label:string;blurb:string}[]=[
 {id:'yue2',label:'YuE2-Turbo',blurb:'Plans and performs scores: songs, instrumentals and covers.'},
 {id:'ace15',label:'ACE-Step 1.5',blurb:'Writes songs, instrumentals and parts, and edits audio in place.'},
 {id:'ace1',label:'ACE-Step 1',blurb:'Rewrites under 3 or over 90 seconds, on your Hugging Face GPU allowance.'},
];

/** The models that can do each job. The first is the one a job starts on before the user picks. */
export const SUPPORTS:Record<Task,Model[]>={
 restyle:['ace15'],rewrite:['ace15','ace1'],extend:['ace15'],
 part:['ace15'],instrumental:['yue2','ace15'],song:['yue2','ace15'],cover:['yue2'],
};

export const modelLabel=(model:Model)=>MODELS.find(m=>m.id===model)!.label;
/** A model named in a request or a saved song, or null for a name this app does not know. */
export function modelOf(value:unknown):Model|null{return MODELS.find(m=>m.id===value)?.id??null;}
/** The chosen model if it can do the task, otherwise the first one that can. */
export const modelFor=(task:Task,chosen:Model)=>SUPPORTS[task].includes(chosen)?chosen:SUPPORTS[task][0];
