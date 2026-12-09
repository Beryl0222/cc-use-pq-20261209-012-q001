import {type Point,check} from "../stream/table.js";
import {type Issue,type Swipe,type Cancel,type Suspend,type Relief as ReliefEvent} from "../stream/bundle.js";
import {type Timetable,type Source} from "../network/timetable.js";
import {type Plan,type Ride,paths} from "../network/paths.js";
import {Loads,type Load} from "./capacity.js";
import {Closures} from "./closures.js";

export type RideState="reserved"|"boarded"|"missed"|"released";
export type Coupon=Ride&{state:RideState;usedAt:number|null;evidence:Point|null;provisional:boolean};

export type ReliefState="unresolved"|"provisional"|"firm";

/** What the desk still owes a ticket after a service suspension. */
export interface Relief {
  /** unresolved: no commitment yet; provisional: time-limited hold; firm: confirmed replacement. */
  state:ReliefState;
  /** Reason retained when the remainder could not be arranged. */
  reason:string|null;
  /** The blocked interval retained for the original account. */
  retained:{trip:string;from:string;to:string}|null;
  /** Expiry of a provisional candidate, if any. */
  expires:number|null;
  /** When the relief decision was recorded. */
  at:number;
  proof:Point|null;
}

export type Ticket={
  id:string;party:string;origin:string;destination:string;issued:number;deadline:number;
  load:Load;itinerary:Coupon[];price:number;issue:Point;change:Point|null;
  status:"open"|"complete"|"missed"|"cancelled";
  relief:Relief|null;
};

export function progress(ticket:Ticket){
  return ticket.itinerary.findIndex(item=>item.state==="reserved");
}

function setLeg(ticket:Ticket,index:number,state:RideState,at:number,point:Point){
  const list=[...ticket.itinerary];
  list[index]={...list[index],state,usedAt:at,evidence:point};
  return list;
}

function isBoarded(coupon:Coupon){return coupon.state==="boarded";}

export class Tickets {
  readonly byId=new Map<string,Ticket>();
  readonly loads:Loads;
  readonly closures:Closures;
  private clock_=0;
  get clock(){return this.clock_;}

  constructor(readonly schedule:Timetable,old?:Tickets) {
    this.loads=old?.loads.clone()??new Loads(id=>schedule.trip(id));
    this.closures=old?.closures.clone()??new Closures(id=>schedule.trip(id));
    if(old){
      for(const [id,ticket] of old.byId) this.byId.set(id,ticket);
      this.clock_=old.clock;
    }
  }

  private addPlan(event:Issue,plan:Plan){
    const load={places:event.size,chairs:event.chairs};
    for(const ride of plan.rides) this.loads.apply({segment:ride.segment,use:load},"reserve");
    return {id:event.ticket,party:event.party,origin:event.from,destination:event.to,issued:event.request,
      deadline:event.deadline,load,price:plan.fare,issue:event.point,change:null,status:"open",relief:null,
      itinerary:plan.rides.map(ride=>({...ride,state:"reserved",usedAt:null,evidence:null,provisional:false}))} satisfies Ticket;
  }

  issue(event:Issue,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"出票必须由调度来源登记");
    check(!this.byId.has(event.ticket),"ticket_exists",at,"该票号已登记");
    check(this.byId.size<20_000,"ticket_limit",at,"同一来件的票号过多");
    this.advance(event.request,event.point);
    const candidates=paths(this.schedule,this.loads,{from:event.from,to:event.to,after:event.request,
      by:event.deadline,load:{places:event.size,chairs:event.chairs},closures:this.closures});
    check(candidates.length,"no_route",at,"没有符合时间和席位要求的接驳路线");
    this.byId.set(event.ticket,this.addPlan(event,candidates[0]));
  }

  get(id:string,at=0){
    const value=this.byId.get(id);
    check(value,"ticket_unknown",at,"找不到对应票号");
    return value;
  }

  /** Release the still-reserved remainders of a ticket and record the state change. */
  private drop(ticket:Ticket,first:number,state:"missed"|"cancelled",at:number,point:Point){
    const list=[...ticket.itinerary];
    for(let i=first;i<list.length;i++){
      const ride=list[i];
      if(ride.state!=="reserved") continue;
      this.loads.apply({segment:ride.segment,use:ticket.load},"release");
      list[i]={...ride,state:state==="missed"&&i===first?"missed":"released",usedAt:at,evidence:point};
    }
    this.byId.set(ticket.id,{...ticket,itinerary:list,status:state,change:point});
  }

  /** Remove provisional holds and return the released itinerary. */
  private releaseProvisional(ticket:Ticket,at:number,point:Point){
    const list:Ticket["itinerary"]=[];
    for(const ride of ticket.itinerary){
      if(ride.provisional&&ride.state==="reserved"){
        this.loads.apply({segment:ride.segment,use:ticket.load},"release");
        continue;
      }
      list.push(ride);
    }
    return list;
  }

  private expire(ticket:Ticket,at:number,point:Point){
    const relief=ticket.relief;
    check(relief,"relief_state",point.from,"没有可失效的临时候选");
    const itinerary=this.releaseProvisional(ticket,at,point);
    return {...ticket,itinerary,change:point,
      relief:{...relief,state:"unresolved",expires:null,at,proof:point}} satisfies Ticket;
  }

  private advance(now:number,point:Point){
    check(now>=this.clock,"event_time",point.from,"接驳事件时刻倒退");
    this.clock_=now;
    for(const ticket of this.byId.values()){
      if(ticket.status!=="open") continue;
      const relief=ticket.relief;
      if(relief?.state==="provisional"){
        const candidate=ticket.itinerary.find(item=>item.provisional&&item.state==="reserved");
        const expired=(relief.expires!==null&&now>=relief.expires)||(candidate!==undefined&&candidate.depart<now);
        if(expired){
          this.byId.set(ticket.id,this.expire(ticket,now,point));
          continue;
        }
      }
      const first=progress(ticket);
      if(first>=0&&ticket.itinerary[first].depart<now) this.drop(ticket,first,"missed",now,point);
    }
  }

  cancel(event:Cancel,origin:Source){
    check(origin.dispatch,"dispatch",event.point.from,"调度来源才可撤销车票");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,event.point.from);
    check(ticket.status==="open","ticket_closed",event.point.from,"车票已经结束办理");
    this.drop(ticket,progress(ticket),"cancelled",event.at,event.point);
  }

  /**
   * Confirm a suspension. Only a fully accepted bundle reaches here, so a
   * partially received notice never releases any seat or validity.
   */
  suspend(event:Suspend,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"停开必须由调度来源登记");
    this.advance(event.at,event.point);
    const trip=this.schedule.trip(event.trip,at);
    const first=trip.calls.findIndex(call=>call.stop===event.from);
    const last=trip.calls.findIndex(call=>call.stop===event.to);
    check(first>=0&&last>=0,"suspend_stop",at,"停开站不在此车次");
    check(first<last,"suspend_range",at,"停开区间须在车次上顺序相连");
    const added=this.closures.add({trip:event.trip,first,last,at:event.at,reason:event.reason,evidence:event.point});
    if(!added) return;
    for(const ticket of this.byId.values()){
      if(ticket.status!=="open") continue;
      const index=ticket.itinerary.findIndex(coupon=>coupon.state==="reserved"&&this.closures.blocked(coupon.segment));
      if(index<0) continue;
      const blocked=ticket.itinerary[index];
      const list=[...ticket.itinerary];
      for(let i=index;i<list.length;i++){
        const coupon=list[i];
        if(coupon.state!=="reserved") continue;
        this.loads.apply({segment:coupon.segment,use:ticket.load},"release");
        list[i]={...coupon,state:"released",usedAt:event.at,evidence:event.point};
      }
      this.byId.set(ticket.id,{...ticket,itinerary:list,change:event.point,
        relief:{state:"unresolved",reason:event.reason,expires:null,at:event.at,proof:event.point,
          retained:{trip:blocked.segment.trip,from:blocked.from,to:blocked.to}}});
    }
  }

  /** The stop and earliest minute a re-planned remainder may start from. */
  private remainder(ticket:Ticket){
    const boarded=ticket.itinerary.filter(isBoarded).at(-1);
    const from=boarded?.to??ticket.origin;
    const at=boarded?.arrive??ticket.issued;
    return {from,at};
  }

  private search(ticket:Ticket,at:number,limit=1){
    const start=this.remainder(ticket);
    const after=Math.max(start.at,at);
    if(after>=ticket.deadline) return [];
    return paths(this.schedule,this.loads,{from:start.from,to:ticket.destination,after,by:ticket.deadline,
      load:ticket.load,closures:this.closures},limit);
  }

  /** Where a ticket can resume and the candidate journeys from that point. */
  offer(id:string,at=0,limit=3){
    const ticket=this.get(id,at);
    const start=this.remainder(ticket);
    const after=Math.max(start.at,at);
    if(after>=ticket.deadline) return {from:start.from,after,deadline:ticket.deadline,plans:[]};
    // Search against a view where this ticket's own remaining holds are free, so
    // the seat it already occupies is never counted as unavailable to itself.
    const clone=new Tickets(this.schedule,this);
    clone.free(id);
    return {from:start.from,after,deadline:ticket.deadline,plans:clone.search(ticket,at,limit)};
  }

  private free(id:string){
    const ticket=this.byId.get(id);
    if(!ticket) return;
    for(const ride of ticket.itinerary){
      if(ride.state==="reserved") this.loads.apply({segment:ride.segment,use:ticket.load},"release");
    }
  }

  private attach(ticket:Ticket,plan:Plan,event:ReliefEvent,provisional:boolean){
    for(const ride of plan.rides) this.loads.apply({segment:ride.segment,use:ticket.load},"reserve");
    const fresh=plan.rides.map(ride=>({...ride,state:"reserved" as RideState,usedAt:null,evidence:null,provisional}));
    const relief=ticket.relief;
    check(relief,"relief_state",event.point.from,"没有待处理的停开影响");
    const next:Relief=provisional
      ?{...relief,state:"provisional",expires:event.until,at:event.at,proof:event.point}
      :{state:"firm",reason:null,retained:null,expires:null,at:event.at,proof:event.point};
    return {...ticket,itinerary:[...this.releaseProvisional(ticket,event.at,event.point),...fresh],
      relief:next,status:"open",change:event.point} satisfies Ticket;
  }

  /** Re-plan the remainder of a ticket affected by a confirmed suspension. */
  relief(event:ReliefEvent,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"救济须由调度来源登记");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,at);
    check(ticket.status==="open","ticket_closed",at,"车票已经结束办理");
    check(ticket.relief&&ticket.relief.state!=="firm","relief_state",at,"该票没有待处理的停开影响");
    const provisional=event.mode==="provisional"||(event.mode==="auto"&&event.until>event.at);
    if(provisional) check(event.until>event.at,"relief_expiry",at,"临时候选的有效期须晚于登记时刻");
    // Drop any earlier provisional hold before searching so the seat being held
    // for this ticket is not counted as taken by its own replacement.
    const base={...ticket,itinerary:this.releaseProvisional(ticket,event.at,event.point)};
    const found=this.search(base,event.at);
    if(!found.length){
      this.byId.set(ticket.id,{...base,change:event.point,
        relief:{...ticket.relief!,state:"unresolved",expires:null,at:event.at,proof:event.point}});
      return;
    }
    this.byId.set(ticket.id,this.attach(base,found[0],event,provisional));
  }

  board(event:Swipe,origin:Source){
    const byte=event.point.from;
    check(origin.boarding.includes(event.trip),"onboard_source",byte,"该来源无权核销此班次");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status==="open","ticket_closed",byte,"车票已经结束办理");
    const current=progress(ticket);
    const coupon=ticket.itinerary[current];
    check(coupon&&coupon.segment.trip===event.trip&&coupon.from===event.stop,"coupon",byte,"车次或上车站点与票段不一致");
    const previous=ticket.itinerary.slice(0,current).filter(isBoarded).at(-1);
    if(previous){
      const walk=coupon.transfer;
      check(walk?walk.from===previous.to&&walk.to===coupon.from:previous.to===coupon.from,
        "coupon",byte,"上车站点与上一票段不衔接");
      const wait=this.schedule.stop(event.stop).minimum+(walk?.minutes??0);
      check(previous.arrive+wait<=event.at,"transfer_time",byte,"当前乘客尚未完成上一段换乘");
    }else{
      check(ticket.issued<=event.at,"boarding_time",byte,"上车不能早于出票");
    }
    check(event.at<=coupon.depart,"boarding_time",byte,"核销晚于本班发车");
    check(!ticket.load.chairs||event.chairReady,"chair_unready",byte,"车载未确认可接收无障碍乘客");
    this.loads.apply({segment:coupon.segment,use:ticket.load},"board");
    let itinerary=setLeg(ticket,current,"boarded",event.at,event.point);
    let relief=ticket.relief;
    if(relief?.state==="provisional"){
      itinerary=itinerary.map(item=>item.provisional&&item.state==="reserved"?{...item,provisional:false}:item);
      relief={...relief,state:"firm",expires:null,retained:null,reason:null};
    }
    const settled=!itinerary.some(item=>item.state==="reserved")&&(relief===null||relief.state==="firm");
    const complete=settled&&itinerary.some(isBoarded);
    this.byId.set(ticket.id,{...ticket,itinerary,relief,status:complete?"complete":"open",change:event.point});
  }

  inspect(now:number){
    check(now>=this.clock,"event_time",0,"查询时间早于已接收的最后事件");
    return [...this.byId.values()].map(ticket=>{
      const index=progress(ticket);
      const relief=ticket.relief;
      const provisional=relief?.state==="provisional";
      const expires=provisional?relief.expires:null;
      const candidate=provisional?ticket.itinerary.find(item=>item.provisional&&item.state==="reserved"):undefined;
      const lapsed=provisional&&((expires!==null&&now>=expires)||(candidate!==undefined&&candidate.depart<now));
      return {id:ticket.id,status:ticket.status,party:ticket.party,
        next:index<0?null:ticket.itinerary[index].segment.trip,
        noShow:!lapsed&&ticket.status==="open"&&index>=0&&ticket.itinerary[index].depart<now,
        relief:relief?{state:relief.state,retained:relief.retained,reason:relief.reason,
          expires,provisional:provisional&&!lapsed,boardable:relief.state==="firm"||(provisional&&!lapsed)}:null};
    });
  }
}
