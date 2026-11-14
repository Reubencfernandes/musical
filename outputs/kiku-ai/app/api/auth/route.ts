import {cookies} from 'next/headers';
import {authorize,freshSession,publicUser,signInProviders,writeSession} from '@/lib/auth';
import {endSession} from '@/lib/supabase';
export const runtime='nodejs';
/** Who is signed in and which ways of signing in this deployment offers. Asking also renews a Kiku account's session. */
export async function GET(){
 const [current,providers]=await Promise.all([freshSession(),signInProviders()]);
 return Response.json({user:current?publicUser(current):null,providers},{headers:{'Cache-Control':'no-store'}});
}
export async function DELETE(req:Request){
 const auth=await authorize(req);if(auth.error)return auth.error;
 // A Kiku account's refresh token is ended at Supabase as well, so a copied cookie stops working.
 if(auth.session.provider==='supabase')await endSession(auth.session.token);
 writeSession(await cookies(),null);
 return Response.json({ok:true},{headers:{'Cache-Control':'no-store'}});
}
