import {check,type Point} from "../stream/table.js";
import {order} from "../stream/values.js";
import {type Trip} from "../network/timetable.js";
import {type Leg} from "./capacity.js";

/**
 * A confirmed service suspension on one trip. `first`/`last` are call indices:
 * the closure covers the adjacent segments [first, last).
 */
export interface Closure {
  trip:string;
  first:number;
  last:number;
  at:number;
  reason:string;
  evidence:Point|null;
}

function same(a:Closure,b:Closure){
  return a.trip===b.trip&&a.first===b.first&&a.last===b.last;
}

export class Closures {
  private readonly items:Closure[]=[];

  constructor(private readonly lookup:(id:string)=>Trip){}

  clone(){
    const copy=new Closures(this.lookup);
    copy.items.push(...this.items);
    return copy;
  }

  /** Re-registering the same trip and stop range is a harmless no-op. */
  add(item:Closure){
    const trip=this.lookup(item.trip);
    check(item.first>=0&&item.last<=trip.calls.length-1&&item.first<item.last,
      "suspend_range",0,"停开区间须为车次上顺序相连的站点");
    if(this.items.some(row=>same(row,item))) return false;
    this.items.push({...item});
    return true;
  }

  all(){
    return [...this.items].sort((a,b)=>order(a.trip,b.trip)||a.first-b.first||a.last-b.last);
  }

  /** Whether any adjacent segment used by a journey leg is suspended. */
  blocked(leg:Leg){
    const trip=this.lookup(leg.trip);
    check(leg.first>=0&&leg.last<=trip.calls.length-1&&leg.first<leg.last,"segment",0,"车次站点范围无效");
    return this.items.some(item=>item.trip===leg.trip&&item.first<leg.last&&leg.first<item.last);
  }

  covers(tripId:string,first:number,last:number){
    return this.items.some(item=>item.trip===tripId&&item.first===first&&item.last===last);
  }
}
