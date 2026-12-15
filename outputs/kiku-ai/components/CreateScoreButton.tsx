import {FileMusic} from 'lucide-react';
export default function CreateScoreButton({disabled}:{disabled:boolean}){
 return <button type="submit" className="score-submit" disabled={disabled}>
  <FileMusic size={19}/>Create score
 </button>;
}
