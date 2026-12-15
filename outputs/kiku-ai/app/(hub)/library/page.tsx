import type {Metadata} from 'next';
import {LibraryScreen} from '@/components/library/Library';
export const metadata:Metadata={title:'Library'};

export default async function LibraryPage({searchParams}:{searchParams:Promise<{tab?:string|string[]}>}){
 return <LibraryScreen initialTab={(await searchParams).tab==='scores'?'scores':'songs'}/>;
}
